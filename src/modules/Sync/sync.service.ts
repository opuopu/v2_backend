import crypto from 'crypto';
import AppError from '../../errors/AppError';
import { canRegisterSheetTab, canSyncNow } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import config from '../../config';
import { enqueueJob } from '../../lib/jobQueue';
import { prisma } from '../../lib/prisma';
import { createRateLimiter, MemoryRateLimitStore } from '../../lib/rateLimiter';

const FORBIDDEN = 'You are not allowed to do this';
export const KAM_SYNC_JOB = 'kamSync';
/** KAM-10: data older than this shows a warning. */
export const STALE_AFTER_MS = 10 * 60 * 1000;

export const WEBHOOK_LIMIT = { max: 6, windowMs: 60 * 1000 };
export const webhookRateLimitStore = new MemoryRateLimitStore();
const webhookLimiter = createRateLimiter(webhookRateLimitStore, WEBHOOK_LIMIT);

const hash = (value: string) => crypto.createHash('sha256').update(value).digest();

export const secretMatches = (given: string | undefined, expected: string | null): boolean => {
  if (!expected || !given) return false;
  return crypto.timingSafeEqual(hash(given), hash(expected));
};

export const syncNow = async (actor: Actor, tree: OrgTree): Promise<{ queued: boolean }> => {
  if (!canSyncNow(actor, tree)) throw new AppError(403, FORBIDDEN);
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (!source) throw new AppError(409, 'No sheet is registered for this month');
  return { queued: await enqueueJob(KAM_SYNC_JOB) };
};

export const handleWebhook = async (secret: string | undefined): Promise<{ queued: boolean }> => {
  if (!secretMatches(secret, config.sync_webhook_secret)) throw new AppError(401, 'Wrong or missing secret');
  const { allowed, retryAfterSeconds } = await webhookLimiter.consume('sync-webhook');
  if (!allowed) throw new AppError(429, `Too many calls; try again in ${retryAfterSeconds} seconds`);
  return { queued: await enqueueJob(KAM_SYNC_JOB) };
};

/** Anyone logged in sees the sync time and the stale flag; only registrars also see the error text. */
export const syncStatus = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  const source = await prisma.sheetSource.findFirst({
    where: { isCurrent: true },
    select: { month: true, tabName: true, lastSyncAt: true, lastError: true },
  });
  if (!source) return { registered: false, lastSyncAt: null, stale: true };
  const stale = !source.lastSyncAt || now.getTime() - source.lastSyncAt.getTime() > STALE_AFTER_MS;
  const base = { registered: true, month: source.month, lastSyncAt: source.lastSyncAt, stale };
  if (!canRegisterSheetTab(actor, tree)) return base;
  return { ...base, tabName: source.tabName, lastError: source.lastError };
};
