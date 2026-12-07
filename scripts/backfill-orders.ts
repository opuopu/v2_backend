import type { PrismaClient } from '../generated/prisma/client';
import { mirrorTabOf } from '../src/modules/Sync/kam.mirror';
import { parseRow, type Lookups } from '../src/modules/Sync/kam.row';
import { isClosedStatus, mergePhases, orderKeyOf, pickCurrentOrder, type PhaseRow } from '../src/modules/Work/work.orders';

// T-269 / ADR 0060 §2.7: gives every existing project one order and points its work items, work events and project
// meetings at it. Adds and fills only; deletes nothing. Each project is one transaction. Safe to run again: a
// project that already has an order gets no new one; only a missing currentOrderId or orderId is filled.
//
// Usage: npx tsx scripts/backfill-orders.ts --dry-run   (writes nothing, prints the counts)
//        npx tsx scripts/backfill-orders.ts             (backfills and prints the counts)

export const SCRIPT_NAME = 'scripts/backfill-orders.ts';
const NO_LOOKUPS: Lookups = { employees: new Map(), aliases: new Map(), profiles: new Map() };

export type BackfillCounts = {
  projects: number;
  ordersCreated: number;
  fromMirror: number;
  fromProject: number;
  fallbackKey: number;
  alreadyHadOrder: number;
  projectsFixedUp: number;
  itemsSet: number;
  eventsSet: number;
  meetingsSet: number;
  failed: number;
};

export type BackfillOptions = {
  dryRun?: boolean;
  /** Limit the run to these projects (tests). */
  projectIds?: string[];
  /** Called inside each project's transaction before it commits (tests use it to fail one project). */
  beforeCommit?: (projectId: string) => Promise<void> | void;
  now?: Date;
};

type ProjectRow = {
  id: string;
  projectKey: string;
  clientUserId: string;
  profileName: string;
  orderNumber: string | null;
  orderDate: Date | null;
  deadlineAt: Date | null;
  valueCents: bigint | null;
  instructionUrl: string | null;
  deliveredBy: string | null;
  status: string;
  sourceId: string | null;
  sheetRow: number | null;
  teamId: string | null;
  currentOrderId: string | null;
};

type MirrorRowLite = { sourceId: string; sheetRow: number; orderKey: string; projectKey: string; values: unknown; lastSeenAt: Date };

const latestMirrorRow = (rows: MirrorRowLite[]): MirrorRowLite => {
  const tab = mirrorTabOf(rows);
  if (!tab) return rows[0];
  const phases = tab.rows.flatMap(({ raw, sheetRow }) => {
    const parsed = parseRow(raw, tab.columns, NO_LOOKUPS);
    return parsed.kind === 'row' ? [{ ...parsed.row, sheetRow }] : [];
  });
  if (phases.length === 0) return rows[0];
  const latest = mergePhases(phases).latest;
  return rows.find((r) => r.sheetRow === latest.sheetRow) ?? rows[0];
};

/** The order a project gets: from its mirror rows when they exist, else from its own fields. */
export const planOrder = (p: ProjectRow, mirror: MirrorRowLite[]) => {
  const own = mirror.filter((m) => m.projectKey === p.projectKey);
  let orderKey = orderKeyOf({ orderNumber: p.orderNumber, clientUserId: p.clientUserId, profileName: p.profileName, orderDate: p.orderDate });
  if (!p.orderNumber?.trim() && own.length > 0) {
    // A project with no Order Number (ADR 0035 left it empty when another project held the number) takes the key of
    // its own sheet row, else of the latest row of its client + profile, so the job (T-270) does not add the same
    // order a second time.
    const sameRow = own.find((m) => m.sourceId === p.sourceId && m.sheetRow === p.sheetRow);
    orderKey = (sameRow ?? latestMirrorRow(own)).orderKey;
  }
  const fallbackKey = orderKey.includes('|');
  const rows = own.filter((m) => m.orderKey === orderKey);
  const tab = mirrorTabOf(rows);
  const phases: (PhaseRow & { sourceId: string; lastSeenAt: Date })[] = [];
  if (tab) {
    for (const { raw, sheetRow } of tab.rows) {
      const parsed = parseRow(raw, tab.columns, NO_LOOKUPS);
      if (parsed.kind !== 'row') continue;
      const m = rows.find((x) => x.sheetRow === sheetRow)!;
      phases.push({ ...parsed.row, sheetRow, sourceId: m.sourceId, lastSeenAt: m.lastSeenAt });
    }
  }
  const base = {
    projectId: p.id,
    orderKey,
    deliveredByTeamId: p.teamId,
    priority: 'MEDIUM' as const,
  };
  if (phases.length > 0) {
    const merged = mergePhases(phases);
    const latest = phases.find((x) => x.sheetRow === merged.latest.sheetRow)!;
    const kamStatus = (merged.status ?? p.status) as never;
    return {
      fromMirror: true,
      fallbackKey,
      data: {
        ...base,
        orderNumber: merged.latest.orderNumber ?? p.orderNumber,
        startDate: merged.startDate,
        deadlineAt: merged.deadlineAt,
        valueCents: merged.valueCents,
        instructionUrl: merged.instructionUrl,
        deliveredBy: merged.deliveredBy,
        kamStatus,
        opsStage: isClosedStatus(kamStatus) ? ('DONE' as const) : ('TODO' as const),
        sourceId: latest.sourceId,
        sheetRow: latest.sheetRow,
        lastSyncedAt: latest.lastSeenAt,
      },
    };
  }
  return {
    fromMirror: false,
    fallbackKey,
    data: {
      ...base,
      orderNumber: p.orderNumber,
      startDate: p.orderDate,
      deadlineAt: p.deadlineAt,
      valueCents: p.valueCents,
      instructionUrl: p.instructionUrl,
      deliveredBy: p.deliveredBy,
      kamStatus: p.status as never,
      opsStage: isClosedStatus(p.status) ? ('DONE' as const) : ('TODO' as const),
      sourceId: p.sourceId,
      sheetRow: p.sheetRow,
      lastSyncedAt: null,
    },
  };
};

const countNull = async (db: PrismaClient, ids: string[]) => {
  const [items, events, meetings] = await Promise.all([
    db.workItem.groupBy({ by: ['projectId'], where: { projectId: { in: ids }, orderId: null }, _count: { _all: true } }),
    db.workEvent.groupBy({ by: ['projectId'], where: { projectId: { in: ids }, orderId: null }, _count: { _all: true } }),
    db.updateMeeting.groupBy({ by: ['projectId'], where: { projectId: { in: ids }, orderId: null }, _count: { _all: true } }),
  ]);
  const toMap = (rows: { projectId: string | null; _count: { _all: number } }[]) => new Map(rows.map((r) => [r.projectId as string, r._count._all]));
  return { items: toMap(items), events: toMap(events), meetings: toMap(meetings) };
};

export const backfillOrders = async (db: PrismaClient, opts: BackfillOptions = {}): Promise<BackfillCounts> => {
  const now = opts.now ?? new Date();
  const projects: ProjectRow[] = await db.project.findMany({
    where: opts.projectIds ? { id: { in: opts.projectIds } } : {},
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      projectKey: true,
      clientUserId: true,
      profileName: true,
      orderNumber: true,
      orderDate: true,
      deadlineAt: true,
      valueCents: true,
      instructionUrl: true,
      deliveredBy: true,
      status: true,
      sourceId: true,
      sheetRow: true,
      teamId: true,
      currentOrderId: true,
    },
  });
  const ids = projects.map((p) => p.id);
  const keys = [...new Set(projects.map((p) => p.projectKey))];
  const mirror: MirrorRowLite[] = await db.kamRow.findMany({
    where: { projectKey: { in: keys } },
    select: { sourceId: true, sheetRow: true, orderKey: true, projectKey: true, values: true, lastSeenAt: true },
  });
  const mirrorByKey = new Map<string, MirrorRowLite[]>();
  for (const m of mirror) mirrorByKey.set(m.projectKey, [...(mirrorByKey.get(m.projectKey) ?? []), m]);
  const existingOrders = await db.order.findMany({
    where: { projectId: { in: ids } },
    select: { id: true, projectId: true, kamStatus: true, startDate: true, createdAt: true },
  });
  const ordersOf = new Map<string, typeof existingOrders>();
  for (const o of existingOrders) ordersOf.set(o.projectId, [...(ordersOf.get(o.projectId) ?? []), o]);
  const nulls = await countNull(db, ids);

  const counts: BackfillCounts = {
    projects: projects.length,
    ordersCreated: 0,
    fromMirror: 0,
    fromProject: 0,
    fallbackKey: 0,
    alreadyHadOrder: 0,
    projectsFixedUp: 0,
    itemsSet: 0,
    eventsSet: 0,
    meetingsSet: 0,
    failed: 0,
  };

  for (const p of projects) {
    const had = ordersOf.get(p.id) ?? [];
    const pending = (nulls.items.get(p.id) ?? 0) + (nulls.events.get(p.id) ?? 0) + (nulls.meetings.get(p.id) ?? 0);
    if (had.length > 0) {
      counts.alreadyHadOrder++;
      // Fill only what is missing: the current order, and orderId on rows written since the last run.
      if (p.currentOrderId && pending === 0) continue;
      const currentId = p.currentOrderId ?? pickCurrentOrder(had)!.id;
      if (opts.dryRun) {
        counts.projectsFixedUp++;
        counts.itemsSet += nulls.items.get(p.id) ?? 0;
        counts.eventsSet += nulls.events.get(p.id) ?? 0;
        counts.meetingsSet += nulls.meetings.get(p.id) ?? 0;
        continue;
      }
      try {
        const res = await db.$transaction(async (tx) => {
          if (!p.currentOrderId) await tx.project.update({ where: { id: p.id }, data: { currentOrderId: currentId } });
          const items = await tx.workItem.updateMany({ where: { projectId: p.id, orderId: null }, data: { orderId: currentId } });
          const events = await tx.workEvent.updateMany({ where: { projectId: p.id, orderId: null }, data: { orderId: currentId } });
          const meetings = await tx.updateMeeting.updateMany({ where: { projectId: p.id, orderId: null }, data: { orderId: currentId } });
          await opts.beforeCommit?.(p.id);
          return { items: items.count, events: events.count, meetings: meetings.count };
        });
        counts.projectsFixedUp++;
        counts.itemsSet += res.items;
        counts.eventsSet += res.events;
        counts.meetingsSet += res.meetings;
      } catch (err) {
        counts.failed++;
        console.error(`Project ${p.id} failed and was rolled back:`, (err as Error).message);
      }
      continue;
    }

    const plan = planOrder(p, mirrorByKey.get(p.projectKey) ?? []);
    if (opts.dryRun) {
      counts.ordersCreated++;
      if (plan.fromMirror) counts.fromMirror++;
      else counts.fromProject++;
      if (plan.fallbackKey) counts.fallbackKey++;
      counts.itemsSet += nulls.items.get(p.id) ?? 0;
      counts.eventsSet += nulls.events.get(p.id) ?? 0;
      counts.meetingsSet += nulls.meetings.get(p.id) ?? 0;
      continue;
    }
    try {
      const res = await db.$transaction(async (tx) => {
        const order = await tx.order.create({ data: { ...plan.data, createdAt: now }, select: { id: true } });
        await tx.project.update({ where: { id: p.id }, data: { currentOrderId: order.id } });
        const items = await tx.workItem.updateMany({ where: { projectId: p.id, orderId: null }, data: { orderId: order.id } });
        const events = await tx.workEvent.updateMany({ where: { projectId: p.id, orderId: null }, data: { orderId: order.id } });
        // Thread meetings have no projectId and are never touched.
        const meetings = await tx.updateMeeting.updateMany({ where: { projectId: p.id, orderId: null }, data: { orderId: order.id } });
        await opts.beforeCommit?.(p.id);
        return { items: items.count, events: events.count, meetings: meetings.count };
      });
      counts.ordersCreated++;
      if (plan.fromMirror) counts.fromMirror++;
      else counts.fromProject++;
      if (plan.fallbackKey) counts.fallbackKey++;
      counts.itemsSet += res.items;
      counts.eventsSet += res.events;
      counts.meetingsSet += res.meetings;
    } catch (err) {
      counts.failed++;
      console.error(`Project ${p.id} failed and was rolled back:`, (err as Error).message);
    }
  }

  const wrote = counts.ordersCreated + counts.projectsFixedUp > 0;
  if (!opts.dryRun && wrote) {
    // ADR 0060 §8: every new action writes an audit row. Who: this script (no user). What: the counts. When: now.
    await db.auditLog.create({
      data: { entity: 'ORDER', entityId: 'backfill', action: 'CREATE', actorId: null, meta: { script: SCRIPT_NAME, ...counts, scoped: !!opts.projectIds }, createdAt: now },
    });
  }
  return counts;
};

/** What should be true after a full run: every project has a current order and every row an orderId. */
export const verifyBackfill = async (db: PrismaClient) => {
  const [projects, orders, noCurrent, items, itemsNull, events, eventsNull, projectMeetings, meetingsNull, threadMeetings] = await Promise.all([
    db.project.count(),
    db.order.count(),
    db.project.count({ where: { currentOrderId: null } }),
    db.workItem.count(),
    db.workItem.count({ where: { orderId: null } }),
    db.workEvent.count(),
    db.workEvent.count({ where: { orderId: null } }),
    db.updateMeeting.count({ where: { projectId: { not: null } } }),
    db.updateMeeting.count({ where: { projectId: { not: null }, orderId: null } }),
    db.updateMeeting.count({ where: { projectId: null } }),
  ]);
  return { projects, orders, noCurrent, items, itemsNull, events, eventsNull, projectMeetings, meetingsNull, threadMeetings };
};

async function main() {
  await import('dotenv/config');
  const dryRun = process.argv.slice(2).includes('--dry-run');
  const { prisma } = await import('../src/lib/prisma');
  const db = prisma as unknown as PrismaClient;
  try {
    const counts = await backfillOrders(db, { dryRun });
    console.log(dryRun ? 'DRY RUN (nothing written):' : 'Backfill done:', JSON.stringify(counts));
    console.log('State:', JSON.stringify(await verifyBackfill(db)));
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
