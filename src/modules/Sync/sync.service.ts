import crypto from 'crypto';
import AppError from '../../errors/AppError';
import { canRegisterSheetTab, canSyncStatus, isSuperAdmin } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import config from '../../config';
import { readSheetTab, sheetCells } from '../../lib/google/readTab';
import { parseServiceAccount } from '../../lib/google/sheetsClient';
import { prisma } from '../../lib/prisma';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { dhakaClock, statusSlotFreeAt } from './kam.status';
import { runKamSync, type KamSyncDeps } from './kam.run';
import { fillProblem, fillSwitchOn, setFillSwitch } from './kam.writeBack';

const FORBIDDEN = 'You are not allowed to do this';
export const SHEET_DOWN = 'KAM sheet not reachable, try again later.';
export const NO_TAB = 'No KAM sheet is set for this month yet.';
// ADR 0151: the button and the webhook fill empty Delivered By cells too.
const defaultDeps: KamSyncDeps = { readTab: readSheetTab, cells: sheetCells };

/** ADR 0117: the address the KAM sheet must be shared with, or null when no key is set. Not a secret. */
export const serviceAccountEmail = (): string | null => {
  try {
    return parseServiceAccount(config.google_service_account_json).client_email;
  } catch {
    return null;
  }
};
/** KAM-10: data older than this shows a warning. */
export const STALE_AFTER_MS = 10 * 60 * 1000;

export const WEBHOOK_LIMIT = { max: 6, windowMs: 60 * 1000 };
// ADR 0054: shared by every API process, so the webhook gets 6 a minute in total, not 6 per process.
export const webhookRateLimitStore = newSharedRateLimitStore();
const webhookLimiter = createSharedRateLimiter(webhookRateLimitStore, 'sync-webhook', WEBHOOK_LIMIT);
/** Tests: clears the shared counter as well as the fallback. */
export const resetWebhookLimit = async (): Promise<void> => {
  webhookRateLimitStore.clear();
  await webhookLimiter.reset('sync-webhook');
};

const hash = (value: string) => crypto.createHash('sha256').update(value).digest();

export const secretMatches = (given: string | undefined, expected: string | null): boolean => {
  if (!expected || !given) return false;
  return crypto.timingSafeEqual(hash(given), hash(expected));
};

/** ADR 0058 §4.4: "Sync status now" under the shared 5-minute slot. */
export const syncStatusNow = async (actor: Actor, tree: OrgTree, deps: KamSyncDeps = defaultDeps): Promise<{ changed: number; syncedAt: Date }> => {
  if (!canSyncStatus(actor, tree)) throw new AppError(403, FORBIDDEN);
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (!source) throw new AppError(409, NO_TAB);
  // ADR 0120: the whole KAM sync, the same as the 10-minute run.
  const { outcome: out } = await runKamSync(deps, { trigger: 'MANUAL', userId: actor.id });
  if (out.status === 'busy') {
    throw new AppError(429, `Synced at ${dhakaClock(out.syncedAt)}. You can sync again at ${dhakaClock(out.nextAt)}.`);
  }
  if (out.status === 'no-source') throw new AppError(409, NO_TAB);
  // ADR 0117: a sheet that is not shared says so, with the address to share it with.
  if (out.status === 'failed') throw new AppError(503, out.notShared ? out.message : SHEET_DOWN);
  return { changed: out.changed, syncedAt: out.syncedAt };
};

/** ADR 0058 §4.6: the webhook runs the status sync under the same slot; a taken slot skips quietly. */
export const handleWebhook = async (
  secret: string | undefined,
  deps: KamSyncDeps = defaultDeps,
): Promise<{ ran: boolean; changed: number }> => {
  if (!secretMatches(secret, config.sync_webhook_secret)) throw new AppError(401, 'Wrong or missing secret');
  const { allowed, retryAfterSeconds } = await webhookLimiter.consume('sync-webhook');
  if (!allowed) throw new AppError(429, `Too many calls; try again in ${retryAfterSeconds} seconds`);
  const { outcome: out } = await runKamSync(deps, { trigger: 'SCHEDULE' });
  if (out.status === 'busy') return { ran: false, changed: 0 };
  if (out.status === 'no-source') throw new AppError(409, NO_TAB);
  if (out.status === 'failed') throw new AppError(503, SHEET_DOWN);
  return { ran: true, changed: out.changed };
};

/** Anyone logged in sees the sync time, the stale flag and whether they may sync; only registrars also see the error text. */
export const syncStatus = async (actor: Actor, tree: OrgTree, _now: Date = new Date()) => {
  const source = await prisma.sheetSource.findFirst({
    where: { isCurrent: true },
    select: { month: true, tabName: true, lastSyncAt: true, lastError: true },
  });
  const canSync = canSyncStatus(actor, tree);
  let freeAt: Date | null = null;
  try {
    freeAt = await statusSlotFreeAt();
  } catch {
    freeAt = null;
  }
  // The store answers by its own clock, so an ended window is already null here.
  const nextAllowedAt = freeAt ? freeAt.toISOString() : null;
  // ADR 0117: whoever registers the tab sees the address the sheet must be shared with, before the first tab too.
  const shareWith = canRegisterSheetTab(actor, tree) ? { serviceAccountEmail: serviceAccountEmail() } : {};
  if (!source) return { registered: false, lastSyncAt: null, stale: true, canSyncStatus: canSync, nextAllowedAt, ...shareWith };
  // ADR 0082: no automatic sync any more, so an old time is normal; only "never synced" counts as stale.
  const stale = !source.lastSyncAt;
  // ADR 0058 §4.5: lastSyncAt is the status sync's time.
  const base = { registered: true, month: source.month, lastSyncAt: source.lastSyncAt, stale, canSyncStatus: canSync, nextAllowedAt };
  if (!canRegisterSheetTab(actor, tree)) return base;
  // ADR 0151: the "Fill empty Delivered By" switch and the last "can't write" message.
  const [on, problem] = await Promise.all([fillSwitchOn(), fillProblem()]);
  return { ...base, tabName: source.tabName, lastError: source.lastError, ...shareWith, fillDeliveredBy: { on, problem: on ? problem : null } };
};

/** ADR 0151: turns the Delivered By write-back on or off. Whoever registers the tab (Super Admin). */
export const setFillDeliveredBy = async (actor: Actor, tree: OrgTree, on: boolean): Promise<{ on: boolean }> => {
  if (!canRegisterSheetTab(actor, tree)) throw new AppError(403, FORBIDDEN);
  return { on: await setFillSwitch(on, actor.id) };
};

/** ADR 0035: the sync log, newest first. Super Admin only. */
export const listRuns = async (actor: Actor, page: number, limit: number) => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  const [rows, total] = await Promise.all([
    prisma.syncRun.findMany({
      orderBy: { startedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        startedAt: true,
        finishedAt: true,
        trigger: true,
        ok: true,
        rowsRead: true,
        created: true,
        filled: true,
        errors: true,
        message: true,
        details: true,
        user: { select: { id: true, fullName: true } },
      },
    }),
    prisma.syncRun.count(),
  ]);
  return { rows, meta: { page, limit, total, totalPage: Math.ceil(total / limit) } };
};
