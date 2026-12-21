import type { Request } from 'express';
import { z } from 'zod';
import { betterLink } from '../../lib/webUrl';
import type { OpsStage, Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import type { ColumnMap } from '../../lib/google/headers';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { postSystemMessage } from '../Message/systemMessage';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { queueFanout } from '../Notification/notification.fanout';
import { queueOrderSummaries } from '../Ai/features/orderSummary';
import { closeOrderTickets } from '../Ticket/ticket.service';
import { isClosedStage, kamStageChanged } from './work.stage';
import { loadLookups, loadProfiles } from '../Sync/kam.create';
import type { KeyRow } from '../Sync/kam.plan';
import { mirrorTabOf, refreshMirrorSafely } from '../Sync/kam.mirror';
import { parseRow, type Lookups, type ParsedRow } from '../Sync/kam.row';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { projectKeyOf } from '../Sync/project.name';
import { groupsOf, readCurrentTab, requireImporter, requireOwnProfile } from './work.kamImport';
import { noticeProjectSelect, projectEventPeople, workNotice, type NoticeProject } from './work.notify';
import { newOrderTeamId } from './work.assign';
import { isClosedStatus, mergePhases, orderKeyOf, pickCurrentOrder, type MergedOrder, type PhaseRow } from './work.orders';

// T-270 / T-271, ADR 0060 §2.4-2.5, §3.3-3.4: one function adds new orders to an existing project and keeps its
// orders in step with KAM. Three paths call it: "Add order to project" on the import card, "Sync from KAM" on the
// project, and the 5-minute status job. Every caller holds the KAM lock and has just read the sheet.
// The job never creates projects: a project with no orders yet (backfill not run) is left alone too.

type Tx = Prisma.TransactionClient;

export type OrderTrigger = 'JOB' | 'ADD_ORDER' | 'KAM_FILL';
export type Missing = 'Amount' | 'Instruction Sheet';

export const fillFirst = (missing: readonly Missing[]) => `Fill these in the KAM sheet first, then try again: ${missing.join(', ')}.`;
/** v4 UI wording §1.7: the banner when the job could not add an order. */
export const waitingLine = (orderNumber: string, missing: readonly Missing[]) => `New order #${orderNumber} is waiting. Fill these in the KAM sheet first: ${missing.join(', ')}`;
export const ALREADY_IN = 'This order is already in the portal.';
export const ROW_GONE = 'This row is no longer in the KAM sheet. Search again.';
export const NO_PROJECT = 'This client and profile have no project yet. Use Create.';

/** The order fields the planner compares. */
export type ExistingOrder = {
  id: string;
  orderKey: string;
  orderNumber: string | null;
  startDate: Date | null;
  deadlineAt: Date | null;
  valueCents: bigint | null;
  instructionUrl: string | null;
  deliveredBy: string | null;
  deliveredByTeamId: string | null;
  kamStatus: string;
  opsStage: string;
  createdAt: Date;
};

const orderSelect = {
  id: true,
  orderKey: true,
  orderNumber: true,
  startDate: true,
  deadlineAt: true,
  valueCents: true,
  instructionUrl: true,
  deliveredBy: true,
  deliveredByTeamId: true,
  kamStatus: true,
  opsStage: true,
  createdAt: true,
} as const;

type Group = { key: string; rows: KeyRow[]; merged: MergedOrder; latest: ParsedRow; latestSheetRow: number };

const phaseOf = ({ row, sheetRow }: KeyRow): PhaseRow => ({
  sheetRow,
  orderNumber: row.orderNumber,
  orderDate: row.orderDate,
  status: row.status,
  deadlineAt: row.deadlineAt,
  instructionUrl: row.instructionUrl,
  deliveredBy: row.deliveredBy,
  valueCents: row.valueCents,
});

/** A project's rows grouped by order key (Q1: phase rows of one Order Number are one order). */
export const orderGroupsOf = (rows: readonly KeyRow[]): Group[] => {
  const byKey = new Map<string, KeyRow[]>();
  for (const k of rows) {
    const key = orderKeyOf(k.row);
    byKey.set(key, [...(byKey.get(key) ?? []), k]);
  }
  return [...byKey].map(([key, list]) => {
    const merged = mergePhases(list.map(phaseOf));
    const latest = list.find((x) => x.sheetRow === merged.latest.sheetRow)!;
    return { key, rows: list, merged, latest: latest.row, latestSheetRow: latest.sheetRow };
  });
};

/** ADR 0058 §1.5 and ADR 0060 §3.4: the same two fields the import checks, on the order's latest row. */
// ADR 0102 §14: most real rows hold only the Delivered Amount (Total Project Value is for phased projects), so an amount
// is missing only when both cells are empty. The total itself is never made up from the other.
export const missingOf = (latest: ParsedRow): Missing[] => [
  ...(latest.totalValueCents === null && latest.valueCents === null ? (['Amount'] as const) : []),
  ...(latest.instructionUrl === null ? (['Instruction Sheet'] as const) : []),
];

const dayOf = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export type OrderUpdate = {
  order: ExistingOrder;
  data: Prisma.OrderUncheckedUpdateInput;
  status: { from: string; to: string } | null;
  dates: { field: 'startDate' | 'deadlineAt'; from: Date | null; to: Date }[];
  filled: string[];
};

export type OrderPlan = {
  adds: Group[];
  blocked: { group: Group; missing: Missing[] }[];
  updates: OrderUpdate[];
};

/**
 * T-325 / ADR 0068: the stage a KAM status change asks for. Delivered → Delivered, Revision → Revision, Cancelled →
 * Done; any other status reopens a closed order to To do. Undefined when the stage stays.
 */
export const kamStageFor = (status: string, current: OpsStage): OpsStage | undefined => {
  if (status === 'CANCELLED') return 'DONE';
  if (status === 'DELIVERED') return 'DELIVERED';
  if (status === 'REVISION') return 'REVISION';
  return isClosedStage(current) ? 'TODO' : undefined;
};

/**
 * What the sheet asks of a project's orders. No database and no clock. T-271: status, start date and deadline follow
 * KAM (a blank or unreadable date changes nothing); value, sheet and Delivered By are filled only when empty.
 */
export const planOrders = (existing: readonly ExistingOrder[], rows: readonly KeyRow[]): OrderPlan => {
  const byKey = new Map(existing.map((o) => [o.orderKey, o]));
  const plan: OrderPlan = { adds: [], blocked: [], updates: [] };
  for (const g of orderGroupsOf(rows)) {
    const o = byKey.get(g.key);
    if (!o) {
      const missing = missingOf(g.latest);
      if (missing.length > 0) plan.blocked.push({ group: g, missing });
      else plan.adds.push(g);
      continue;
    }
    const data: Prisma.OrderUncheckedUpdateInput = {};
    const u: OrderUpdate = { order: o, data, status: null, dates: [], filled: [] };
    const m = g.merged;
    if (m.status && m.status !== o.kamStatus) {
      data.kamStatus = m.status;
      const stage = kamStageFor(m.status, o.opsStage as OpsStage);
      if (stage) data.opsStage = stage;
      u.status = { from: o.kamStatus, to: m.status };
    }
    if (m.startDate && dayOf(m.startDate) !== dayOf(o.startDate)) {
      data.startDate = m.startDate;
      u.dates.push({ field: 'startDate', from: o.startDate, to: m.startDate });
    }
    if (m.deadlineAt && m.deadlineAt.getTime() !== o.deadlineAt?.getTime()) {
      data.deadlineAt = m.deadlineAt;
      u.dates.push({ field: 'deadlineAt', from: o.deadlineAt, to: m.deadlineAt });
    }
    // ADR 0083: the order's amount follows the sheet when it changes, not only when blank.
    if (m.valueCents !== null && m.valueCents !== o.valueCents) {
      data.valueCents = m.valueCents;
      u.filled.push('valueCents');
    }
    if (betterLink(o.instructionUrl, m.instructionUrl)) {
      data.instructionUrl = m.instructionUrl;
      u.filled.push('instructionUrl');
    }
    if (o.deliveredBy === null && m.deliveredBy) {
      data.deliveredBy = m.deliveredBy;
      u.filled.push('deliveredBy');
    }
    if (o.deliveredByTeamId === null && g.latest.team) {
      data.deliveredByTeamId = g.latest.team.teamId;
      u.filled.push('deliveredByTeamId');
    }
    if (Object.keys(data).length > 0) plan.updates.push(u);
  }
  return plan;
};

const orderLabel = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;

/** The Portal Bot line for a new order (v4 UI wording §1.1). */
export const orderBotLine = (orderNumber: string, url: string) => `Instruction sheet for #${orderNumber}: ${url}`;

/** ADR 0060 §2.4: points the project at its current order. Returns the id. */
export const recomputeCurrentOrder = async (tx: Tx, projectId: string): Promise<string | null> => {
  const orders = await tx.order.findMany({ where: { projectId }, select: { id: true, kamStatus: true, startDate: true, createdAt: true } });
  const current = pickCurrentOrder(orders)?.id ?? null;
  const p = await tx.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } });
  if (p && p.currentOrderId !== current) await tx.project.update({ where: { id: projectId }, data: { currentOrderId: current } });
  return current;
};

export type SyncProject = NoticeProject & { workOpen: boolean; workClosedAt: Date | null };
export const syncProjectSelect = { ...noticeProjectSelect, workOpen: true, workClosedAt: true } as const;

export type AddedOrder = { id: string; orderNumber: string; url: string };
export type OrderSyncResult = {
  added: AddedOrder[];
  blocked: { orderNumber: string; missing: Missing[] }[];
  statusChanged: number;
  datesChanged: number;
  filled: number;
  /** After the commit: the notices, the live event and the chat line. Never throws. */
  publish: () => Promise<void>;
};

export type OrderSyncInput = {
  project: SyncProject;
  rows: readonly KeyRow[];
  sourceId: string;
  actorId: string | null;
  trigger: OrderTrigger;
  /** Add order to project: add only this Order Number (others are still updated). */
  onlyOrder?: string | null;
  now: Date;
};

const EMPTY: Omit<OrderSyncResult, 'publish'> = { added: [], blocked: [], statusChanged: 0, datesChanged: 0, filled: 0 };

/**
 * The shared function. Call inside a transaction that holds the KAM lock, with the project's rows from a fresh read.
 * Adds the new orders (order line, Portal Bot line, audit row, reopen, notices to both sides minus the actor) and
 * updates the existing ones. The unique (project, orderKey) makes a second add a no-op.
 */
export const syncProjectOrders = async (tx: Tx, tree: OrgTree, input: OrderSyncInput): Promise<OrderSyncResult> => {
  const { project: p, now, actorId } = input;
  const existing = await tx.order.findMany({ where: { projectId: p.id }, select: orderSelect });
  if (existing.length === 0) return { ...EMPTY, publish: async () => undefined };

  const plan = planOrders(existing, input.rows);
  // Stage and ticket events gathered in the transaction, sent by `publish` after the commit.
  const afterCommit: (() => Promise<void>)[] = [];
  const wanted = (g: Group) => !input.onlyOrder || g.key === input.onlyOrder || g.merged.latest.orderNumber === input.onlyOrder;
  const out: Omit<OrderSyncResult, 'publish'> = {
    ...EMPTY,
    added: [],
    blocked: plan.blocked.filter((b) => wanted(b.group)).map((b) => ({ orderNumber: b.group.merged.latest.orderNumber ?? b.group.key, missing: b.missing })),
  };

  for (const u of plan.updates) {
    const label = orderLabel(u.order);
    const { opsStage: wantedStage, ...rest } = u.data;
    await tx.order.update({ where: { id: u.order.id }, data: { ...rest, lastSyncedAt: now } });
    // T-325: the stage goes through setOpsStage (the STAGE_CHANGED line, and stage.changed after commit).
    const stage = await kamStageChanged(tx, u.order.id, wantedStage as OpsStage | undefined, now);
    if (stage) afterCommit.push(stage.publish);
    // T-296: Delivered or Done ends what Request delivery and QC waiting waited for; Portal Bot closes them.
    if (stage && isClosedStage(stage.to)) afterCommit.push(...(await closeOrderTickets(tx, u.order.id, ['REQUEST_DELIVERY', 'QC_WAITING'], null, now)));
    if (u.status) {
      // data model: an order's KAM status change keeps the KAM_STATUS type, now with orderId. The job's project
      // status step may have written the same change a moment ago (same clock): that line gets the order instead.
      const meta = { orderId: u.order.id, orderNumber: label, ...u.status };
      const same = await tx.workEvent.findFirst({ where: { projectId: p.id, type: 'KAM_STATUS', createdAt: now, meta: { path: ['to'], equals: u.status.to } }, select: { id: true } });
      if (same) await tx.workEvent.update({ where: { id: same.id }, data: { orderId: u.order.id, meta } });
      else await tx.workEvent.create({ data: { projectId: p.id, orderId: u.order.id, type: 'KAM_STATUS', meta, createdAt: now } });
      out.statusChanged++;
    }
    for (const d of u.dates) {
      await tx.workEvent.create({
        data: {
          projectId: p.id,
          orderId: u.order.id,
          type: 'ORDER_DATE_CHANGED',
          meta: { orderId: u.order.id, orderNumber: label, field: d.field, from: d.from?.toISOString() ?? null, to: d.to.toISOString() },
          createdAt: now,
        },
      });
      out.datesChanged++;
    }
    out.filled += u.filled.length;
  }

  for (const g of plan.adds.filter(wanted)) {
    const m = g.merged;
    // T-292 / ADR 0060 Q3: Delivered By's team, else the profile's default Ops team.
    const teamId = await newOrderTeamId(tx, p.profileId, g.latest.team?.teamId, m.deliveredBy);
    const kamStatus = m.status ?? 'WIP';
    const { count } = await tx.order.createMany({
      data: [
        {
          projectId: p.id,
          orderKey: g.key,
          orderNumber: m.latest.orderNumber,
          startDate: m.startDate,
          deadlineAt: m.deadlineAt,
          valueCents: m.valueCents,
          instructionUrl: m.instructionUrl,
          deliveredBy: m.deliveredBy,
          deliveredByTeamId: teamId,
          kamStatus,
          opsStage: isClosedStatus(kamStatus) ? 'DONE' : 'TODO',
          sourceId: input.sourceId,
          sheetRow: g.latestSheetRow,
          lastSyncedAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 0) continue; // added a moment ago by another path
    const order = await tx.order.findUniqueOrThrow({ where: { projectId_orderKey: { projectId: p.id, orderKey: g.key } }, select: { id: true } });
    const label = m.latest.orderNumber ?? g.key;
    const url = m.instructionUrl as string;
    await tx.workEvent.create({
      data: {
        projectId: p.id,
        orderId: order.id,
        type: 'ORDER_ADDED',
        actorId,
        meta: {
          orderId: order.id,
          orderNumber: label,
          startDate: m.startDate?.toISOString() ?? null,
          deadlineAt: m.deadlineAt?.toISOString() ?? null,
          valueCents: m.valueCents?.toString() ?? null,
          by: actorId ? 'import' : 'job',
        },
        createdAt: now,
      },
    });
    // The Portal Bot line: no actor.
    await tx.workEvent.create({ data: { projectId: p.id, orderId: order.id, type: 'INSTRUCTION_SHEET', actorId: null, meta: { url, orderId: order.id, orderNumber: label }, createdAt: now } });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: order.id,
      action: 'ORDER_ADD',
      actorId,
      meta: { projectId: p.id, orderKey: g.key, orderNumber: label, trigger: input.trigger, sheetRows: g.rows.map((r) => r.sheetRow) },
    });
    out.added.push({ id: order.id, orderNumber: label, url });
  }

  if (out.added.length > 0 || out.statusChanged > 0) await recomputeCurrentOrder(tx, p.id);

  let reopened = false;
  if (out.added.length > 0) {
    const { count } = await tx.project.updateMany({ where: { id: p.id, workOpen: false }, data: { workOpen: true } });
    if (count === 1 && p.workClosedAt) {
      // v4 UI wording §1.1: "Reopened by new order #<id>".
      await tx.workEvent.create({ data: { projectId: p.id, type: 'REOPENED', actorId: null, meta: { side: null, byName: null, orderNumber: out.added[0].orderNumber }, createdAt: now } });
      reopened = true;
    }
  }
  if (out.added.length > 0 || out.statusChanged > 0) await tx.project.update({ where: { id: p.id }, data: { workActivityAt: now } });

  const publishers: (() => Promise<void>)[] = [];
  for (const a of out.added) {
    // ADR 0056 as amended by ADR 0060: both sides hear of a new order; never the person who added it.
    const n = await workNotice(
      tx,
      tree,
      p,
      { type: NOTIFICATION_TYPE.ORDER_ADDED, to: ['OPERATION', 'SALES'], fromSide: actorId ? 'SALES' : null, actorId, popup: true, extra: { orderId: a.id, orderNumber: a.orderNumber } },
      now,
    );
    publishers.push(n.publish);
  }

  const added = out.added;
  const publish = async () => {
    for (const send of afterCommit) await send();
    if (added.length === 0) return;
    // T-313: one AI summary per new order for the Ops Lead (only when AI is on; never throws).
    await queueOrderSummaries(added.map((a) => a.id));
    for (const send of publishers) {
      try {
        await send();
      } catch (err) {
        console.error('Sending a new order notice failed', p.id, (err as Error).message);
      }
    }
    try {
      // T-282: Sales side is its Leads, Managers and the current holder only (projectEventPeople).
      const ids = new Set<string>([...(actorId ? [actorId] : []), ...(await projectEventPeople(prisma, tree, p))]);
      // ADR 0051: ids only; screens reload what they show. A reopen also changes the Open tab.
      for (const a of added) await queueFanout({ userIds: [...ids], event: { type: 'order.created', projectId: p.id, orderId: a.id } });
      if (reopened) await queueFanout({ userIds: [...ids], event: { type: 'work_changed', projectId: p.id, byId: actorId } });
    } catch (err) {
      console.error('Queueing the new order event failed', p.id, (err as Error).message);
    }
    // ADR 0052: the same Portal Bot line in the project group when chat is on. A job-added order has no sender.
    if (actorId) {
      try {
        const group = await prisma.conversation.findUnique({ where: { projectId: p.id }, select: { id: true } });
        for (const a of added) {
          if (group) await postSystemMessage({ conversationId: group.id, senderId: actorId, clientId: `kam-order-${a.id}`, body: orderBotLine(a.orderNumber, a.url) });
        }
      } catch (err) {
        console.error('Posting the order instruction sheet line failed', p.id, (err as Error).message);
      }
    }
  };
  return { ...out, publish };
};

/**
 * Import (T-260) makes the project's orders with it, one per Order Number of the group: no order line and no extra
 * notice, since the project itself is new. The current order is set before any thread line is written.
 */
export const createImportOrders = async (tx: Tx, projectId: string, rows: readonly KeyRow[], sourceId: string, actorId: string | null, now: Date): Promise<string | null> => {
  const profileId = (await tx.project.findUnique({ where: { id: projectId }, select: { profileId: true } }))?.profileId ?? null;
  for (const g of orderGroupsOf(rows)) {
    const m = g.merged;
    const kamStatus = m.status ?? 'WIP';
    const order = await tx.order.create({
      data: {
        projectId,
        orderKey: g.key,
        orderNumber: m.latest.orderNumber,
        startDate: m.startDate,
        deadlineAt: m.deadlineAt,
        valueCents: m.valueCents,
        instructionUrl: m.instructionUrl,
        deliveredBy: m.deliveredBy,
        deliveredByTeamId: await newOrderTeamId(tx, profileId, g.latest.team?.teamId, m.deliveredBy),
        kamStatus,
        opsStage: isClosedStatus(kamStatus) ? 'DONE' : 'TODO',
        sourceId,
        sheetRow: g.latestSheetRow,
        lastSyncedAt: now,
      },
      select: { id: true },
    });
    await writeAudit(tx, { entity: 'ORDER', entityId: order.id, action: 'ORDER_ADD', actorId, meta: { projectId, orderKey: g.key, orderNumber: m.latest.orderNumber, trigger: 'IMPORT' } });
  }
  return recomputeCurrentOrder(tx, projectId);
};

// ───────────────────────── The 5-minute job ─────────────────────────

export type JobOrderCounts = { projects: number; added: number; blocked: number; statusChanged: number; datesChanged: number; filled: number; failed: number };

/**
 * The job's part (ADR 0060 §3.3): the tab it has just read, grouped by client + profile. Only projects whose orders
 * need a change open a transaction; each project is its own transaction under the KAM lock, so one failure never
 * stops the rest. Never creates a project.
 */
export const syncOrdersFromTab = async (sourceId: string, rows: string[][], columns: ColumnMap, now: Date, lookups?: Lookups): Promise<JobOrderCounts> => {
  const counts: JobOrderCounts = { projects: 0, added: 0, blocked: 0, statusChanged: 0, datesChanged: 0, filled: 0, failed: 0 };
  const look = lookups ?? (await loadLookups());
  const byKey = new Map<string, KeyRow[]>();
  rows.slice(1).forEach((raw, i) => {
    const parsed = parseRow(raw, columns, look);
    if (parsed.kind !== 'row') return;
    byKey.set(parsed.row.projectKey, [...(byKey.get(parsed.row.projectKey) ?? []), { row: parsed.row, sheetRow: i + 2 }]);
  });
  if (byKey.size === 0) return counts;

  const found = await prisma.project.findMany({
    where: { projectKey: { in: [...byKey.keys()] }, orders: { some: {} } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, projectKey: true, createdAt: true },
  });
  // One project per key (ADR 0035): the oldest one is the project.
  const oldestAll = await prisma.project.findMany({ where: { projectKey: { in: [...new Set(found.map((f) => f.projectKey))] } }, orderBy: { createdAt: 'asc' }, select: { id: true, projectKey: true } });
  const oldest = new Map<string, string>();
  for (const p of oldestAll) if (!oldest.has(p.projectKey)) oldest.set(p.projectKey, p.id);
  const ids = found.filter((f) => oldest.get(f.projectKey) === f.id).map((f) => f.id);
  const orders = await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { ...orderSelect, projectId: true } });
  const ordersOf = new Map<string, ExistingOrder[]>();
  for (const o of orders) ordersOf.set(o.projectId, [...(ordersOf.get(o.projectId) ?? []), o]);

  const todo = found.filter((f) => {
    if (!ids.includes(f.id)) return false;
    const plan = planOrders(ordersOf.get(f.id) ?? [], byKey.get(f.projectKey) ?? []);
    counts.blocked += plan.blocked.length;
    return plan.adds.length > 0 || plan.updates.length > 0;
  });
  if (todo.length === 0) return counts;

  const tree = await getOrgTree();
  for (const f of todo) {
    try {
      const res = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
          const project = await tx.project.findUnique({ where: { id: f.id }, select: syncProjectSelect });
          if (!project) return null;
          return syncProjectOrders(tx, tree, { project, rows: byKey.get(f.projectKey) ?? [], sourceId, actorId: null, trigger: 'JOB', now });
        },
        { timeout: 60_000, maxWait: 60_000 },
      );
      if (!res) continue;
      counts.projects++;
      counts.added += res.added.length;
      counts.statusChanged += res.statusChanged;
      counts.datesChanged += res.datesChanged;
      counts.filled += res.filled;
      await res.publish();
    } catch (err) {
      counts.failed++;
      console.error('Syncing the orders of a project failed', f.id, (err as Error).message);
    }
  }
  return counts;
};

/** Never throws; a failure is logged and the job goes on. */
export const syncOrdersFromTabSafely = async (sourceId: string, rows: string[][], columns: ColumnMap, now: Date): Promise<JobOrderCounts | null> => {
  try {
    return await syncOrdersFromTab(sourceId, rows, columns, now);
  } catch (err) {
    console.error('Syncing orders from KAM failed', (err as Error).message);
    return null;
  }
};

// ───────────────────────── Add order to project ─────────────────────────

export const addOrderBodySchema = z
  .object({
    clientUserId: z.string().trim().min(1, 'Enter the Client User ID').max(200),
    profileName: z.string().trim().min(1, 'Pick a profile').max(200),
    orderNumber: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type AddOrderBody = z.infer<typeof addOrderBodySchema>;

export type AddOrderResult = { project: { id: string; name: string }; added: { id: string; orderNumber: string }[]; message: string };

/**
 * POST /work/kam-import/order: the import permission (ADR 0060: a Sales user of the profile's own Sales team, or Super Admin). Reads the sheet again,
 * refreshes the mirror and adds the new order(s) of this client + profile to its project.
 */
export const addOrderToProject = async (actor: Actor, tree: OrgTree, body: AddOrderBody): Promise<AddOrderResult> => {
  requireImporter(actor, tree);
  const tab = await readCurrentTab();
  await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
  const lookups = await loadLookups();
  const key = projectKeyOf(body.clientUserId, body.profileName);
  const now = new Date();

  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      const project = await tx.project.findFirst({ where: { projectKey: key }, orderBy: { createdAt: 'asc' }, select: syncProjectSelect });
      if (!project) throw new AppError(404, NO_PROJECT);
      const profiles = await loadProfiles(tx);
      const [g] = groupsOf(tab, { ...lookups, profiles: profiles.byKey }, (r) => r.projectKey === key);
      if (!g) throw new AppError(404, ROW_GONE);
      const owner = await tx.project.findUnique({ where: { id: project.id }, select: { profileId: true } });
      await requireOwnProfile(tx, actor, tree, g.latest.row.profileId ?? owner?.profileId);
      if (body.orderNumber && !g.rows.some((r) => r.row.orderNumber === body.orderNumber || orderKeyOf(r.row) === body.orderNumber)) throw new AppError(404, ROW_GONE);
      const res = await syncProjectOrders(tx, tree, { project, rows: g.rows, sourceId: tab.source.id, actorId: actor.id, trigger: 'ADD_ORDER', onlyOrder: body.orderNumber ?? null, now });
      if (res.added.length === 0) {
        // Nothing is added; a blocked order says which fields are missing. The transaction still keeps the updates.
        return { project, res, error: res.blocked.length > 0 ? fillFirst(res.blocked[0].missing) : ALREADY_IN };
      }
      return { project, res, error: null };
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  await out.res.publish();
  if (out.error) throw new AppError(out.error === ALREADY_IN ? 409 : 422, out.error);
  const added = out.res.added.map((a) => ({ id: a.id, orderNumber: a.orderNumber }));
  return {
    project: { id: out.project.id, name: out.project.name },
    added,
    message: added.map((a) => `Order #${a.orderNumber} added to ${out.project.clientUserId}.`).join(' '),
  };
};

/** The route handler, kept here so the shared controller is not touched. */
export const addOrderHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const data = await addOrderToProject(req.actor, req.orgTree, addOrderBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: data.message, data });
});

/**
 * Orders of this client + profile in the KAM mirror that wait on Amount or Instruction Sheet (v4 UI wording §1.7
 * banner). Reads the mirror only.
 */
export const waitingOrders = async (projectId: string): Promise<{ orderNumber: string; missing: Missing[] }[]> => {
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { projectKey: true, orders: { select: orderSelect } } });
  if (!p || p.orders.length === 0) return [];
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (!source) return [];
  const tab = mirrorTabOf(await prisma.kamRow.findMany({ where: { sourceId: source.id, projectKey: p.projectKey }, select: { sheetRow: true, values: true } }));
  if (!tab) return [];
  const none: Lookups = { employees: new Map(), aliases: new Map(), profiles: new Map() };
  const rows: KeyRow[] = tab.rows.flatMap(({ raw, sheetRow }) => {
    const parsed = parseRow(raw, tab.columns, none);
    return parsed.kind === 'row' ? [{ row: parsed.row, sheetRow }] : [];
  });
  return planOrders(p.orders, rows).blocked.map((b) => ({ orderNumber: b.group.merged.latest.orderNumber ?? b.group.key, missing: b.missing }));
};
