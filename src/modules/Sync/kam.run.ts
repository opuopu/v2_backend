import { autoImportNew } from '../Work/work.kamImport';
import { runStatusSyncInSlot, type SlotOutcome, type StatusDeps } from './kam.status';
import { lastSyncLog, logImportRun, skippedKey, type ImportLog, type ImportLogItem } from './sync.importLog';
import { fillSummary, runFill, type SheetCells } from './kam.writeBack';

// ADR 0120: one KAM sync, the same for the 10-minute run, the Super Admin's "Update order statuses" and the webhook.
// 1. Orders the portal has: order status, deadline, amount and Instruction Sheet follow the sheet (kam.status).
// 2. New orders, any status: into their team's thread for the client + profile, or a new one; none without a team.
// 3. ADR 0151: an empty Delivered By cell of an order with a portal team gets that team's dropdown text (kam.writeBack).
// 4. One row in the sync log listing each new thread, joined order, updated order (field, old → new), skipped order and
//    filled Delivered By cell; no row when nothing changed and nothing new was skipped.

export type KamSyncOptions = {
  trigger: 'SCHEDULE' | 'MANUAL';
  userId?: string | null;
  /** The 10-minute run looks for new orders even when a Super Admin has just synced. */
  importWhenBusy?: boolean;
};

export type KamSyncResult = { outcome: SlotOutcome; log: ImportLog | null; logged: boolean };

const updatedItems = (updated: NonNullable<Extract<SlotOutcome, { status: 'done' }>['pending']>['updated']): ImportLogItem[] =>
  updated.map((u) => ({
    kind: 'updated',
    client: u.client,
    profile: u.profile,
    orderNumber: u.orderNumber,
    teamId: u.teamId,
    team: null,
    projectId: u.projectId,
    reason: null,
    changes: u.changes,
  }));

/** `cells`: the sheet writer for the Delivered By write-back; without it nothing is written (ADR 0151). */
export type KamSyncDeps = StatusDeps & { cells?: SheetCells };

export const runKamSync = async (deps: KamSyncDeps, opts: KamSyncOptions): Promise<KamSyncResult> => {
  const startedAt = new Date();
  const outcome = await runStatusSyncInSlot(deps, { trigger: opts.trigger, userId: opts.userId ?? null, defer: true });
  // A failed read wrote its own failed row; no tab means nothing to do.
  if (outcome.status === 'failed' || outcome.status === 'no-source') return { outcome, log: null, logged: false };
  // The write-back runs on every run, also when the status slot was taken (it reads the tab itself then).
  if (outcome.status === 'busy' && !opts.importWhenBusy) {
    await runFill(opts.trigger === 'MANUAL' ? 'Update order statuses' : 'sync', deps);
    return { outcome, log: null, logged: false };
  }
  const pending = outcome.status === 'done' ? (outcome.pending ?? null) : null;

  let found: Awaited<ReturnType<typeof autoImportNew>>;
  try {
    found = await autoImportNew(new Date(), pending?.tab);
  } catch (err) {
    found = { status: 'failed', message: (err as Error).message.slice(0, 200) };
  }

  // ADR 0151: every run, whether or not a status changed; never fails the sync. Without this run's tab it reads it.
  const wrote = await runFill(opts.trigger === 'MANUAL' ? 'Update order statuses' : 'sync', deps, pending?.tab ?? null);
  const filled = wrote.status === 'done' ? wrote.filled : [];

  const updated = pending ? updatedItems(pending.updated) : [];
  const fromImport = found.status === 'done' ? found.log : null;
  const log: ImportLog = {
    source: 'sync',
    created: fromImport?.created ?? 0,
    joined: fromImport?.joined ?? 0,
    updated: updated.length,
    skipped: fromImport?.skipped ?? 0,
    items: [...(fromImport?.items.filter((i) => i.kind !== 'skipped') ?? []), ...updated, ...(fromImport?.items.filter((i) => i.kind === 'skipped') ?? [])],
    importError: found.status === 'failed' ? found.message : null,
    ...(filled.length ? { filledDeliveredBy: filled } : {}),
  };
  if (found.status === 'done' && (found.created > 0 || found.joined > 0 || found.skipped.length > 0)) {
    console.warn(`KAM sync: ${found.created} new threads, ${found.joined} orders joined, ${updated.length} orders updated, ${found.skipped.length} skipped`);
  }
  if (found.status === 'failed') console.warn('KAM sync could not look for new orders:', found.message);

  // No row when nothing changed and nothing new was skipped. "New" is checked against the last sync row, which every
  // process writes, so the API (button, webhook) and the worker (10-minute run) agree.
  const last = await lastSyncLog().catch(() => null);
  const statusQuiet = !pending || (pending.quiet && updated.length === 0);
  const importQuiet = log.created === 0 && log.joined === 0 && skippedKey(log) === skippedKey(last) && (log.importError ?? null) === (last?.importError ?? null);
  if (statusQuiet && importQuiet && filled.length === 0) return { outcome, log, logged: false };

  const message = [
    pending?.message ?? 'Looked for new orders (the status sync had just run)',
    log.importError ? `New orders not looked for: ${log.importError}` : '',
    // The write-back's result, every logged run (without a sheet writer there is nothing to say).
    deps.cells ? fillSummary(wrote) : '',
  ]
    .filter(Boolean)
    .join('; ');
  await logImportRun({
    startedAt: pending?.startedAt ?? startedAt,
    trigger: opts.trigger,
    userId: opts.userId ?? null,
    log,
    rowsRead: pending?.rowsRead ?? 0,
    // Orders updated; a thread made before orders existed counts by its own status change.
    filled: Math.max(updated.length, pending?.changed ?? 0),
    message,
  });
  return { outcome, log, logged: true };
};
