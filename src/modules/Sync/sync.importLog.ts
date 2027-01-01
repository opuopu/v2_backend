import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';

// ADR 0118: what a KAM import did, kept on its row in the sync log (sync_runs.details) for Super Admin.
// ADR 0120: the sync's rows also list the orders it updated, field by field.

/** One field the sync changed on an order the portal has: Order status, Deadline, Amount, Instruction Sheet, or (ADR 0143) its Order Number. */
export type FieldChange = { field: 'Order status' | 'Deadline' | 'Amount' | 'Instruction Sheet' | 'Order Number'; from: string | null; to: string | null };

export type ImportLogItem = {
  kind: 'created' | 'joined' | 'updated' | 'skipped';
  client: string;
  profile: string | null;
  orderNumber: string | null;
  teamId: string | null;
  /** Filled from teamId when the row is written. */
  team: string | null;
  /** The thread the order is in; null for a skipped order. */
  projectId: string | null;
  reason: string | null;
  /** For an updated order. */
  changes?: FieldChange[];
};

/**
 * `created` counts new threads; `joined` orders that went into a thread their team already had; `updated` orders the
 * portal has whose fields changed. `source` is 'sync' on a KAM sync's row (ADR 0120), 'import' on a person's import.
 * `importError`: why new orders could not be looked for, when they could not.
 */
export type ImportLog = {
  source?: 'sync' | 'import';
  created: number;
  joined: number;
  updated?: number;
  skipped: number;
  items: ImportLogItem[];
  importError?: string | null;
  /** ADR 0151: empty Delivered By cells the sync filled with the portal team. */
  filledDeliveredBy?: { sheetRow: number; orderNumber: string; text: string }[];
};

export const emptyImportLog = (): ImportLog => ({ created: 0, joined: 0, skipped: 0, items: [] });

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "2 new threads, 1 order joined, 4 orders updated, 3 skipped"; only the parts that are not zero. */
export const importSummary = (log: Pick<ImportLog, 'created' | 'joined' | 'skipped' | 'updated'>): string => {
  const parts = [
    log.created ? plural(log.created, 'new thread', 'new threads') : '',
    log.joined ? plural(log.joined, 'order joined', 'orders joined') : '',
    log.updated ? plural(log.updated, 'order updated', 'orders updated') : '',
    log.skipped ? `${log.skipped} skipped` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Nothing new';
};

type GroupLike = { latest: { row: { clientUserId: string; profileName: string } } };
type PlacedLike = { orders: { orderNumber: string; joined: boolean; projectId: string; teamId: string | null }[] };

/** Adds what placeOrders did for one client + profile to the log. */
export const addPlaced = (log: ImportLog, g: GroupLike, placed: PlacedLike): void => {
  const threads = new Set<string>();
  for (const o of placed.orders) {
    if (o.joined) log.joined += 1;
    else threads.add(o.projectId);
    log.items.push({
      kind: o.joined ? 'joined' : 'created',
      client: g.latest.row.clientUserId,
      profile: g.latest.row.profileName || null,
      orderNumber: o.orderNumber,
      teamId: o.teamId,
      team: null,
      projectId: o.projectId,
      reason: null,
    });
  }
  log.created += threads.size;
};

export const addSkipped = (log: ImportLog, item: { client: string; profile: string | null; orderNumber: string | null; teamId?: string | null; reason: string }): void => {
  log.skipped += 1;
  log.items.push({ kind: 'skipped', client: item.client, profile: item.profile, orderNumber: item.orderNumber, teamId: item.teamId ?? null, team: null, projectId: null, reason: item.reason });
};

/** The skipped orders of a log, as one comparable text: the same list twice means nothing new was skipped. */
export const skippedKey = (log: Pick<ImportLog, 'items'> | null | undefined): string =>
  (log?.items ?? [])
    .filter((i) => i.kind === 'skipped')
    .map((i) => `${i.client}|${i.profile ?? ''}|${i.orderNumber ?? ''}|${i.reason ?? ''}`)
    .sort()
    .join('\n');

/** The details of the last KAM sync row, or null. Rows of a person's import are not looked at. */
export const lastSyncLog = async (): Promise<ImportLog | null> => {
  const row = await prisma.syncRun.findFirst({
    where: { details: { path: ['source'], equals: 'sync' } },
    orderBy: { startedAt: 'desc' },
    select: { details: true },
  });
  return (row?.details as unknown as ImportLog | null) ?? null;
};

/** Puts the team names on the items. */
const withTeamNames = async (log: ImportLog): Promise<ImportLog> => {
  const ids = [...new Set(log.items.flatMap((i) => (i.teamId ? [i.teamId] : [])))];
  if (ids.length === 0) return log;
  const teams = await prisma.orgUnit.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const name = new Map(teams.map((t) => [t.id, t.name]));
  return { ...log, items: log.items.map((i) => ({ ...i, team: i.teamId ? (name.get(i.teamId) ?? null) : null })) };
};

export type ImportRunRow = {
  startedAt: Date;
  finishedAt?: Date;
  trigger: 'SCHEDULE' | 'MANUAL';
  userId: string | null;
  log: ImportLog;
  ok?: boolean;
  rowsRead?: number;
  filled?: number;
  message?: string | null;
};

/** One row in the sync log. "New" is new threads plus orders joined. Never throws: a failed write is logged. */
export const logImportRun = async (r: ImportRunRow): Promise<void> => {
  try {
    const log = await withTeamNames(r.log);
    await prisma.syncRun.create({
      data: {
        startedAt: r.startedAt,
        finishedAt: r.finishedAt ?? new Date(),
        trigger: r.trigger,
        userId: r.userId,
        ok: r.ok ?? true,
        rowsRead: r.rowsRead ?? 0,
        created: log.created + log.joined,
        filled: r.filled ?? 0,
        errors: 0,
        message: r.message ?? null,
        details: log as unknown as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    console.error('Writing the sync log failed', (err as Error).message);
  }
};
