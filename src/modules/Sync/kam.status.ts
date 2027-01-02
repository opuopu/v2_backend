import { findHeaders, type ColumnMap } from '../../lib/google/headers';
import { SheetNotSharedError } from '../../lib/google/sheetsClient';
import { PgRateLimitStore } from '../../lib/pgRateLimitStore';
import { prisma } from '../../lib/prisma';
import type { RateLimitHit, RateLimitStore } from '../../lib/rateLimiter';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notifyNow } from '../Notification/notification.service';
import { SYNC_LOCK_KEY } from './kam.sync';
import { keepsMaintenance, latestStatus } from './kam.plan';
import { parseRow, type Lookups, type ParsedRow } from './kam.row';
import { refreshMirrorSafely } from './kam.mirror';
import { isClosedStatus, normaliseOrderKey, orderKeyOf, pickCurrentOrder } from '../Work/work.orders';
import { syncOrdersFromTabSafely, type SyncedOrder } from '../Work/work.orderSync';

// ADR 0058 §4, ADR 0107: moves the status of projects that came from KAM, and the status and deadline of their orders
// (by hand also start date, amount and sheet link). It never creates a project or an order and never sets a team.

/** One shared slot for the whole portal (ADR 0058 §4.3): the worker job, "Sync status now" and the webhook. */
export const STATUS_SYNC_KEY = 'kam-status-sync';
export const STATUS_SYNC_WINDOW_MS = 5 * 60 * 1000;

/** The rate-limit store the slot lives in. `peek` reads the slot without taking it. */
export type StatusSlotStore = RateLimitStore & { peek(key: string): Promise<RateLimitHit | null> };

let slotStore: StatusSlotStore = new PgRateLimitStore(prisma);
/** Tests swap in a store with their own clock. */
export const useStatusSlotStore = (store: StatusSlotStore): void => {
  slotStore = store;
};
export const statusSlotStore = (): StatusSlotStore => slotStore;

export type SlotResult = { ok: true; until: Date } | { ok: false; syncedAt: Date; nextAt: Date };

/** Takes the slot when it is free. A taken slot reports when it was taken and when it frees. */
export const takeStatusSlot = async (store: StatusSlotStore = slotStore, key = STATUS_SYNC_KEY): Promise<SlotResult> => {
  const hit = await store.increment(key, STATUS_SYNC_WINDOW_MS);
  const nextAt = new Date(hit.resetAt);
  if (hit.count <= 1) return { ok: true, until: nextAt };
  return { ok: false, syncedAt: new Date(hit.resetAt - STATUS_SYNC_WINDOW_MS), nextAt };
};

/** A run that could not read the sheet gives the slot back, so the next check retries. */
export const freeStatusSlot = (store: StatusSlotStore = slotStore, key = STATUS_SYNC_KEY): Promise<void> => store.reset(key);

/** When the slot frees, or null when it is free now. */
export const statusSlotFreeAt = async (store: StatusSlotStore = slotStore, key = STATUS_SYNC_KEY): Promise<Date | null> => {
  const hit = await store.peek(key);
  return hit && hit.count > 0 ? new Date(hit.resetAt) : null;
};

export type StatusTrigger = 'SCHEDULE' | 'MANUAL';
export type StatusDeps = { readTab: (spreadsheetId: string, tabName: string) => Promise<string[][]>; now?: () => Date };
/** `defer`: a run that reads the sheet fine does not write its log row; the caller writes it (ADR 0118, the automatic run). */
export type StatusOptions = { trigger?: StatusTrigger; userId?: string | null; defer?: boolean };

/** The log row a deferred run did not write. `quiet`: it changed nothing. `updated`: the orders it changed (ADR 0120). */
export type PendingRun = {
  startedAt: Date;
  rowsRead: number;
  changed: number;
  message: string;
  quiet: boolean;
  updated: SyncedOrder[];
  /** The tab as read, so new orders are looked for in the same read. */
  tab: { source: { id: string; spreadsheetId: string; tabName: string }; rows: string[][]; headers: Extract<ReturnType<typeof findHeaders>, { ok: true }> };
};

export type StatusOutcome =
  | { status: 'no-source' }
  | { status: 'failed'; message: string; notShared?: boolean }
  | { status: 'done'; changed: number; rowsRead: number; syncedAt: Date; pending?: PendingRun };

const NO_LOOKUPS: Lookups = { employees: new Map(), aliases: new Map(), profiles: new Map() };

/** Only the key columns, Order Status and Incoming Date; every other column is ignored. */
const statusColumns = (columns: ColumnMap): ColumnMap => ({
  required: columns.required,
  optional: { status: columns.optional.status, orderDate: columns.optional.orderDate, orderNumber: columns.optional.orderNumber },
});

const logRun = async (startedAt: Date, finishedAt: Date, opts: StatusOptions, ok: boolean, rowsRead: number, changed: number, message: string | null) => {
  try {
    await prisma.syncRun.create({
      data: {
        startedAt,
        finishedAt,
        trigger: opts.trigger ?? 'SCHEDULE',
        userId: opts.userId ?? null,
        ok,
        rowsRead,
        created: 0,
        filled: changed,
        errors: 0,
        message,
      },
    });
  } catch (err) {
    console.error('Writing the sync log failed', (err as Error).message);
  }
};

/** Logged for Super Admin; a new error is told to them once, the same error again stays quiet. */
const fail = async (
  source: { id: string; lastError: string | null },
  message: string,
  startedAt: Date,
  now: Date,
  opts: StatusOptions,
  notShared = false,
): Promise<StatusOutcome> => {
  try {
    if (source.lastError !== message) {
      await prisma.sheetSource.update({ where: { id: source.id }, data: { lastError: message } });
      const admins = await prisma.user.findMany({
        where: { systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      await notifyNow(
        admins.map((a) => a.id),
        NOTIFICATION_TYPE.SYNC_ERROR,
        { sourceId: source.id, message },
      );
    }
  } catch (err) {
    console.error('Recording a status sync failure failed', (err as Error).message);
  }
  await logRun(startedAt, now, opts, false, 0, 0, message);
  return notShared ? { status: 'failed', message, notShared } : { status: 'failed', message };
};

/** One status run over the current tab. Does not take the slot; see runStatusSyncInSlot. */
export const runStatusSync = async (deps: StatusDeps, opts: StatusOptions = {}): Promise<StatusOutcome> => {
  const clock = deps.now ?? (() => new Date());
  const source = await prisma.sheetSource.findFirst({
    where: { isCurrent: true },
    select: { id: true, spreadsheetId: true, tabName: true, lastError: true },
  });
  if (!source) return { status: 'no-source' };
  const startedAt = clock();

  let rows: string[][];
  try {
    rows = await deps.readTab(source.spreadsheetId, source.tabName);
  } catch (err) {
    return fail(source, (err as Error).message, startedAt, clock(), opts, err instanceof SheetNotSharedError);
  }
  const headers = findHeaders(rows[0] ?? []);
  if (!headers.ok) return fail(source, `Missing required column(s): ${headers.missing.join(', ')}`, startedAt, clock(), opts);

  const columns = statusColumns(headers.columns);
  const byKey = new Map<string, { row: ParsedRow; sheetRow: number }[]>();
  let rowsRead = 0;
  rows.slice(1).forEach((raw, i) => {
    const result = parseRow(raw, columns, NO_LOOKUPS);
    if (result.kind === 'blank') return;
    rowsRead++;
    if (result.kind !== 'row') return;
    const list = byKey.get(result.row.projectKey) ?? [];
    list.push({ row: result.row, sheetRow: i + 2 });
    byKey.set(result.row.projectKey, list);
  });

  const now = clock();
  let changed = 0;
  try {
    changed = await prisma.$transaction(
      async (tx) => {
        // The same lock as the import and the maintenance create, so a project made meanwhile is seen whole.
        await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
        const found = await tx.project.findMany({
          where: { projectKey: { in: [...byKey.keys()] } },
          orderBy: { createdAt: 'asc' },
          select: { id: true, projectKey: true, status: true, origin: true, sourceId: true, sheetRow: true, notInSheetAt: true, orders: { select: { id: true, orderKey: true, kamStatus: true, startDate: true, createdAt: true, kamStatusPending: true } } },
        });

        let n = 0;
        for (const p of found) {
          // ADR 0106: a client may have several threads; each follows the rows of its own orders.
          const own = new Set(p.orders.map((o) => normaliseOrderKey(o.orderKey)));
          const all = byKey.get(p.projectKey) ?? [];
          const mine = own.size ? all.filter((r) => own.has(orderKeyOf(r.row))) : all;
          // A new month's tab is a copy of the last one without Delivered and Cancelled rows. A project whose orders are
          // in the current tab moves to it, so the screens (current tab only) keep showing it. A project made in the
          // portal (no tab) and one whose orders are not here (last month's Delivered or Cancelled) stay as they are.
          const sheetRow = mine.length > 0 ? Math.min(...mine.map((r) => r.sheetRow)) : null;
          if (sheetRow !== null && p.sourceId && (p.sourceId !== source.id || p.notInSheetAt)) {
            await tx.project.update({ where: { id: p.id }, data: { sourceId: source.id, sheetRow, notInSheetAt: null } });
          }
          // ADR 0040: a project made in the portal keeps its status.
          if (p.origin !== 'KAM') continue;
          // ADR 0158: the current order's status the portal has not written to the sheet yet is not read back.
          if (pickCurrentOrder(p.orders)?.kamStatusPending) continue;
          const latest = latestStatus(mine);
          if (!latest || latest === p.status || keepsMaintenance(p.status, latest)) continue;
          // The project follows its current order: it is not closed while that order is open.
          const current = pickCurrentOrder(p.orders);
          if (isClosedStatus(latest) && current && !isClosedStatus(current.kamStatus)) continue;
          await tx.workEvent.create({ data: { projectId: p.id, type: 'KAM_STATUS', meta: { from: p.status, to: latest }, createdAt: now } });
          await tx.project.update({ where: { id: p.id }, data: { status: latest, workActivityAt: now } });
          n++;
        }
        await tx.sheetSource.update({ where: { id: source.id }, data: { lastSyncAt: now, lastError: null } });
        return n;
      },
      { timeout: 60_000, maxWait: 60_000 },
    );
  } catch (err) {
    return fail(source, (err as Error).message, startedAt, clock(), opts);
  }

  // ADR 0060 §3.1: the same read refreshes the KAM mirror. A mirror failure is logged and does not undo the statuses.
  const mirror = await refreshMirrorSafely(source.id, rows, headers.columns, now);
  const mirrorNote = mirror ? `; mirror ${mirror.inserted} new, ${mirror.updated} changed, ${mirror.deleted} removed` : '; mirror not refreshed';
  // ADR 0120: every KAM sync (the 10-minute run, Update order statuses, the webhook) moves exactly the order status,
  // deadline, amount and Instruction Sheet of orders the portal has, and a team for an order that has none
  // (Needs-a-team §C). Never a client, a profile or another field.
  const orders = await syncOrdersFromTabSafely(source.id, rows, headers.columns, now, true);
  const orderNote = orders
    ? `; orders ${orders.statusChanged + orders.datesChanged + orders.filled} changed${orders.failed ? `, ${orders.failed} failed` : ''}`
    : '; orders not synced';
  const message = `Status sync: ${changed} changed${mirrorNote}${orderNote}`;
  if (opts.defer) {
    const quiet = changed === 0 && !!mirror && !!orders && orders.statusChanged + orders.datesChanged + orders.filled === 0 && !orders.failed;
    return { status: 'done', changed, rowsRead, syncedAt: now, pending: { startedAt, rowsRead, changed, message, quiet, updated: orders?.updated ?? [], tab: { source: { id: source.id, spreadsheetId: source.spreadsheetId, tabName: source.tabName }, rows, headers } } };
  }
  await logRun(startedAt, clock(), opts, true, rowsRead, changed, message);
  return { status: 'done', changed, rowsRead, syncedAt: now };
};

export type SlotOutcome = StatusOutcome | { status: 'busy'; syncedAt: Date; nextAt: Date };

/** Takes the shared slot and runs. A run that wrote nothing (no tab, sheet down) gives the slot back. */
export const runStatusSyncInSlot = async (deps: StatusDeps, opts: StatusOptions = {}, store: StatusSlotStore = slotStore): Promise<SlotOutcome> => {
  const slot = await takeStatusSlot(store);
  if (!slot.ok) return { status: 'busy', syncedAt: slot.syncedAt, nextAt: slot.nextAt };
  let outcome: StatusOutcome;
  try {
    outcome = await runStatusSync(deps, opts);
  } catch (err) {
    await freeStatusSlot(store);
    throw err;
  }
  if (outcome.status !== 'done') await freeStatusSlot(store);
  return outcome;
};

/** HH:MM in Dhaka time (UTC+6, no daylight saving), 24-hour. */
export const dhakaClock = (at: Date): string => new Date(at.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(11, 16);
