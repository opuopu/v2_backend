import type { Request } from 'express';
import { z } from 'zod';
import { betterLink, isWebUrl } from '../../lib/webUrl';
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
import { isClosedStage, kamStageChanged, stageLeft } from './work.stage';
import { loadLookups, loadProfiles } from '../Sync/kam.create';
import type { KeyRow } from '../Sync/kam.plan';
import { mirrorTabOf, refreshMirrorSafely } from '../Sync/kam.mirror';
import { parseRow, type Lookups, type ParsedRow } from '../Sync/kam.row';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { projectKeyOf } from '../Sync/project.name';
import { groupsOf, keysInPortal, placeOrders, readCurrentTab, requireImporter, requireOwnProfile, worthAThread } from './work.kamImport';
import { addPlaced, emptyImportLog, logImportRun, type FieldChange } from '../Sync/sync.importLog';
import { noticeProjectSelect, projectEventPeople, workNotice, type NoticeProject } from './work.notify';
import { isClosedStatus, mergePhases, normaliseOrderKey, normaliseOrderNumber, orderKeyOf, pickCurrentOrder, tipMainKeyOf, type MergedOrder, type PhaseRow } from './work.orders';
import { ordersWithKeys, raiseDuplicateOrder, type OrderElsewhere } from './work.duplicateOrder';
import { syncTips, type TipCounts } from './work.tips';
import { syncDeliveredBy, type DeliveredByCounts } from './work.deliveredBy';
import { NO_SHEET_LINE, onOrderTeamGiven, promoteTeamedNra } from '../Sync/kam.teamOwner';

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
  /** ADR 0143: where the order was last read, to know a row whose Order Number changed. */
  sourceId?: string | null;
  sheetRow?: number | null;
  /** ADR 0143: tips counted in the value. */
  tips?: { amountCents: bigint }[];
  /** ADR 0158: the portal's status waits to be written to the sheet; the sheet's status is not read meanwhile. */
  kamStatusPending?: boolean;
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
  sourceId: true,
  sheetRow: true,
  tips: { select: { amountCents: true } },
  kamStatusPending: true,
} as const;

export type Group = { key: string; rows: KeyRow[]; merged: MergedOrder; latest: ParsedRow; latestSheetRow: number };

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
];
// ADR 0158: an order without an Instruction Sheet is added like any other; the thread says the sheet is not found yet.

const dayOf = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export type OrderUpdate = {
  order: ExistingOrder;
  data: Prisma.OrderUncheckedUpdateInput;
  status: { from: string; to: string } | null;
  dates: { field: 'startDate' | 'deadlineAt'; from: Date | null; to: Date }[];
  filled: string[];
  /** ADR 0120: the sync's fields that changed, old → new, for the sync log. */
  changes: FieldChange[];
  /** ADR 0143: the row's Order Number changed and the old one is no longer in the sheet; the order takes the new one. */
  renamed?: { fromKey: string; toKey: string; fromNumber: string | null; toNumber: string };
  /** ADR 0158: the order had no Instruction Sheet and the sheet has one now. */
  linkFound?: string;
};

/** A sheet link replaces the stored one when it is a different real address, or the stored one is empty or only words. */
export const linkChanged = (stored: string | null | undefined, next: string | null | undefined): boolean =>
  betterLink(stored, next) || (!!next && isWebUrl(next) && next.trim() !== (stored ?? '').trim());

const money = (cents: bigint | null): string | null => (cents === null ? null : `$${(Number(cents) / 100).toFixed(2)}`);
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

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
 * What the sheet asks of a project's orders. No database and no clock. Status, deadline, amount (Delivered Amount)
 * and Instruction Sheet follow the sheet; a blank or unreadable cell changes nothing. Fill from KAM also moves the
 * start date. `brief` (ADR 0120, the KAM sync: the 10-minute run, Update order statuses and the webhook): exactly
 * those four fields and nothing else.
 */
export type PlanContext = {
  /** The tab the rows come from. An order last read from this tab at a row whose number changed is renamed (ADR 0143). */
  sourceId?: string;
  /** Every order key of the whole tab; by default the keys of `rows`. */
  sheetKeys?: ReadonlySet<string>;
};

export const planOrders = (existing: readonly ExistingOrder[], rows: readonly KeyRow[], brief = false, ctx: PlanContext = {}): OrderPlan => {
  // ADR 0143: keys compare in the normalised form; of two orders with one key the older one is the order.
  const byKey = new Map<string, ExistingOrder>();
  for (const o of [...existing].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const k = normaliseOrderKey(o.orderKey);
    if (!byKey.has(k)) byKey.set(k, o);
  }
  const plan: OrderPlan = { adds: [], blocked: [], updates: [] };
  const groups = orderGroupsOf(rows);
  const sheetKeys = ctx.sheetKeys ?? new Set(groups.map((g) => g.key));
  const claimed = new Set<string>();
  for (const g of groups) {
    let o = byKey.get(g.key);
    let renamed: OrderUpdate['renamed'];
    if (!o && ctx.sourceId && g.merged.latest.orderNumber) {
      // ADR 0143: the same sheet row of the same tab held another Order Number, which is in the sheet no more.
      const at = new Set(g.rows.map((r) => r.sheetRow));
      const old = existing.filter(
        (e) => e.sourceId === ctx.sourceId && e.sheetRow != null && at.has(e.sheetRow) && !e.orderKey.includes('|') && !sheetKeys.has(normaliseOrderKey(e.orderKey)) && !claimed.has(e.id),
      );
      if (old.length === 1) {
        o = old[0];
        renamed = { fromKey: o.orderKey, toKey: g.key, fromNumber: o.orderNumber, toNumber: g.merged.latest.orderNumber };
      }
    }
    if (!o) {
      const missing = missingOf(g.latest);
      if (missing.length > 0) plan.blocked.push({ group: g, missing });
      else plan.adds.push(g);
      continue;
    }
    claimed.add(o.id);
    const data: Prisma.OrderUncheckedUpdateInput = {};
    const u: OrderUpdate = { order: o, data, status: null, dates: [], filled: [], changes: [] };
    const m = g.merged;
    if (renamed) {
      data.orderKey = renamed.toKey;
      data.orderNumber = renamed.toNumber;
      u.renamed = renamed;
      u.changes.push({ field: 'Order Number', from: renamed.fromNumber ?? renamed.fromKey, to: renamed.toNumber });
    } else {
      // ADR 0143: the number is shown as the sheet has it; a key stored before the normaliser takes the normalised form.
      const shown = m.latest.orderNumber;
      if (shown && shown !== o.orderNumber) data.orderNumber = shown;
      if (o.orderKey !== g.key && !existing.some((e) => e.orderKey === g.key)) data.orderKey = g.key;
    }
    // ADR 0143: where the order is in the tab now, so a later change of its number is known by its row.
    if (ctx.sourceId && (o.sourceId !== ctx.sourceId || o.sheetRow !== g.latestSheetRow)) {
      data.sourceId = ctx.sourceId;
      data.sheetRow = g.latestSheetRow;
    }
    if (m.status && m.status !== o.kamStatus && !o.kamStatusPending) {
      data.kamStatus = m.status;
      const stage = kamStageFor(m.status, o.opsStage as OpsStage);
      if (stage) data.opsStage = stage;
      u.status = { from: o.kamStatus, to: m.status };
      u.changes.push({ field: 'Order status', from: o.kamStatus, to: m.status });
    }
    if (!brief && m.startDate && dayOf(m.startDate) !== dayOf(o.startDate)) {
      data.startDate = m.startDate;
      u.dates.push({ field: 'startDate', from: o.startDate, to: m.startDate });
    }
    if (m.deadlineAt && m.deadlineAt.getTime() !== o.deadlineAt?.getTime()) {
      data.deadlineAt = m.deadlineAt;
      u.dates.push({ field: 'deadlineAt', from: o.deadlineAt, to: m.deadlineAt });
      u.changes.push({ field: 'Deadline', from: iso(o.deadlineAt), to: iso(m.deadlineAt) });
    }
    // ADR 0083: the order's amount follows the sheet when it changes, not only when blank (ADR 0120: in the sync too).
    // ADR 0143: plus the tips counted in it.
    const value = m.valueCents === null ? null : m.valueCents + (o.tips ?? []).reduce((a, t) => a + t.amountCents, BigInt(0));
    if (value !== null && value !== o.valueCents) {
      data.valueCents = value;
      u.filled.push('valueCents');
      u.changes.push({ field: 'Amount', from: money(o.valueCents), to: money(value) });
    }
    if (linkChanged(o.instructionUrl, m.instructionUrl)) {
      data.instructionUrl = m.instructionUrl;
      // ADR 0158: the first link of an order added without one gets the normal Instruction Sheet line (once).
      if (!o.instructionUrl?.trim() && m.instructionUrl) u.linkFound = m.instructionUrl;
      u.filled.push('instructionUrl');
      u.changes.push({ field: 'Instruction Sheet', from: o.instructionUrl, to: m.instructionUrl });
    }
    // ADR 0106: Delivered By is not read here; the job reads it after this plan (work.deliveredBy.ts, Needs-a-team §C).
    if (Object.keys(data).length > 0) plan.updates.push(u);
  }
  return plan;
};

const orderLabel = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;

/** The Portal Bot line for a new order (v4 UI wording §1.1). */
export const orderBotLine = (orderNumber: string, url: string) => `Instruction sheet for #${orderNumber}: ${url}`;

/**
 * Where an order sits in the current KAM tab: read from it, or its Order Number is in the tab's mirror (an order carried
 * forward from last month keeps last month's tab id until it is read again). Null when it is not in the current tab.
 */
export const currentTabPlace = async (
  db: Pick<Tx, 'sheetSource' | 'kamRow'>,
  order: { orderKey: string; sourceId: string | null; sheetRow: number | null },
): Promise<{ sourceId: string; sheetRow: number } | null> => {
  const current = await db.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (!current) return null;
  const row = await db.kamRow.findFirst({ where: { sourceId: current.id, orderKey: normaliseOrderKey(order.orderKey) }, orderBy: { sheetRow: 'asc' }, select: { sheetRow: true } });
  if (row) return { sourceId: current.id, sheetRow: row.sheetRow };
  if (order.sourceId === current.id && order.sheetRow != null) return { sourceId: current.id, sheetRow: order.sheetRow };
  return null;
};

/**
 * ADR 0060 §2.4: points the project at its current order. Returns the id. When that order is open, the project follows
 * it: a KAM project that says Delivered or Cancelled takes the order's status, and a project on another KAM tab moves to
 * the order's tab and row, so it shows in the current month. A project made in the portal (no tab) keeps its tab, and
 * (ADR 0040) its status.
 */
export const recomputeCurrentOrder = async (tx: Tx, projectId: string, now: Date = new Date()): Promise<string | null> => {
  const orders = await tx.order.findMany({ where: { projectId }, select: { id: true, orderKey: true, kamStatus: true, startDate: true, createdAt: true, sourceId: true, sheetRow: true } });
  const cur = pickCurrentOrder(orders);
  const current = cur?.id ?? null;
  const p = await tx.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true, status: true, origin: true, sourceId: true, sheetRow: true, notInSheetAt: true } });
  if (!p) return current;
  const data: Prisma.ProjectUncheckedUpdateInput = {};
  if (p.currentOrderId !== current) data.currentOrderId = current;
  if (cur && !isClosedStatus(cur.kamStatus)) {
    if (p.origin === 'KAM' && isClosedStatus(p.status)) {
      data.status = cur.kamStatus;
      data.workActivityAt = now;
      await tx.workEvent.create({ data: { projectId, type: 'KAM_STATUS', meta: { from: p.status, to: cur.kamStatus }, createdAt: now } });
    }
    // Only ever to the current tab, and only when the order is in it: a project never moves back to an older month.
    const place = p.sourceId ? await currentTabPlace(tx, cur) : null;
    if (place && (p.sourceId !== place.sourceId || p.notInSheetAt)) Object.assign(data, { ...place, notInSheetAt: null });
  }
  if (Object.keys(data).length > 0) await tx.project.update({ where: { id: projectId }, data });
  return current;
};

export type SyncProject = NoticeProject & { workOpen: boolean; workClosedAt: Date | null };
export const syncProjectSelect = { ...noticeProjectSelect, workOpen: true, workClosedAt: true } as const;

export type AddedOrder = { id: string; orderNumber: string; url: string | null };
export type UpdatedOrder = { orderId: string; orderNumber: string; changes: FieldChange[] };
export type OrderSyncResult = {
  added: AddedOrder[];
  /** ADR 0120: the thread's own orders whose sync fields changed. */
  updated: UpdatedOrder[];
  blocked: { orderNumber: string; missing: Missing[] }[];
  statusChanged: number;
  datesChanged: number;
  filled: number;
  /** ADR 0143: orders not added (or not renamed) because another project has the number; each raised a sync issue. */
  duplicates: { orderNumber: string; sheetRow: number; projectId: string }[];
  /** After the commit: the notices, the live event and the chat line. Never throws. */
  publish: () => Promise<void>;
};

export type OrderSyncInput = {
  project: SyncProject;
  rows: readonly KeyRow[];
  sourceId: string;
  actorId: string | null;
  trigger: OrderTrigger;
  /** ADR 0106: the order keys that may join this thread; none when left out. The thread's own orders are always updated. */
  addKeys?: ReadonlySet<string>;
  /** The automatic run: of the thread's own orders only the status and the deadline follow the sheet. */
  brief?: boolean;
  /** ADR 0143: every order key of the tab (an order whose number changed is renamed only when its old key is gone). */
  sheetKeys?: ReadonlySet<string>;
  /** The tab's raw rows, kept with a duplicate-order issue. */
  tabRows?: readonly string[][];
  now: Date;
};

const EMPTY: Omit<OrderSyncResult, 'publish'> = { added: [], updated: [], blocked: [], statusChanged: 0, datesChanged: 0, filled: 0, duplicates: [] };

/**
 * The shared function. Call inside a transaction that holds the KAM lock, with the project's rows from a fresh read.
 * Adds the new orders (order line, Portal Bot line, audit row, reopen, notices to both sides minus the actor) and
 * updates the existing ones. The unique (project, orderKey) makes a second add a no-op.
 */
export const syncProjectOrders = async (tx: Tx, tree: OrgTree, input: OrderSyncInput): Promise<OrderSyncResult> => {
  const { project: p, now, actorId } = input;
  const existing = await tx.order.findMany({ where: { projectId: p.id }, select: orderSelect });
  const addKeys = input.addKeys ?? new Set<string>();
  if (existing.length === 0 && addKeys.size === 0) return { ...EMPTY, publish: async () => undefined };

  const plan = planOrders(existing, input.rows, input.brief, { sourceId: input.sourceId, sheetKeys: input.sheetKeys });
  // Stage and ticket events gathered in the transaction, sent by `publish` after the commit.
  const afterCommit: (() => Promise<void>)[] = [];
  const wanted = (g: Group) => addKeys.has(g.key);
  const out: Omit<OrderSyncResult, 'publish'> = {
    ...EMPTY,
    added: [],
    updated: [],
    duplicates: [],
    blocked: plan.blocked.filter((b) => wanted(b.group)).map((b) => ({ orderNumber: b.group.merged.latest.orderNumber ?? b.group.key, missing: b.missing })),
  };

  // ADR 0143: a number another project has is never added here, nor taken by a rename; a person decides.
  const groupOf = new Map(orderGroupsOf(input.rows).map((g) => [g.key, g]));
  const askedKeys = [...plan.adds.filter(wanted).map((g) => g.key), ...plan.updates.flatMap((u) => (u.renamed ? [u.renamed.toKey] : []))];
  const elsewhere = askedKeys.length ? await ordersWithKeys(tx, askedKeys) : new Map<string, OrderElsewhere>();
  const isDuplicate = async (key: string): Promise<boolean> => {
    const at = elsewhere.get(key);
    const g = groupOf.get(key);
    if (!at || at.projectId === p.id || !g) return false;
    const orderNumber = g.merged.latest.orderNumber ?? key;
    await raiseDuplicateOrder(tx, { sourceId: input.sourceId, sheetRow: g.latestSheetRow, orderNumber, at, cells: input.tabRows?.[g.latestSheetRow - 1], employeeId: g.latest.salesEmployeeId });
    out.duplicates.push({ orderNumber, sheetRow: g.latestSheetRow, projectId: at.projectId });
    return true;
  };

  for (const u of plan.updates) {
    if (u.renamed && (await isDuplicate(u.renamed.toKey))) continue;
    const label = orderLabel(u.order);
    if (u.changes.length > 0) out.updated.push({ orderId: u.order.id, orderNumber: label, changes: u.changes });
    const { opsStage: wantedStage, ...rest } = u.data;
    // ADR 0158: only the sync that first stores the link adds its line (a second sync at the same moment finds it set).
    const linkFirst = u.linkFound ? (await tx.order.updateMany({ where: { id: u.order.id, OR: [{ instructionUrl: null }, { instructionUrl: '' }] }, data: { instructionUrl: u.linkFound } })).count === 1 : false;
    await tx.order.update({ where: { id: u.order.id }, data: { ...rest, lastSyncedAt: now } });
    // T-325: the stage goes through setOpsStage (the STAGE_CHANGED line, and stage.changed after commit).
    const stage = await kamStageChanged(tx, u.order.id, wantedStage as OpsStage | undefined, now);
    if (stage) afterCommit.push(stage.publish);
    // T-296: Delivered or Done ends what Request delivery and QC waiting waited for; Portal Bot closes them.
    if (stage && isClosedStage(stage.to)) afterCommit.push(...(await closeOrderTickets(tx, u.order.id, ['REQUEST_DELIVERY', 'QC_WAITING'], null, now)));
    // Any other move out of QC or Delivery requested ends those tickets too, and rejects a message held for QC.
    // Delivered or Done keeps its own handling above, so a held message is not marked sent back there.
    if (stage && !isClosedStage(stage.to)) afterCommit.push(...(await stageLeft(tx, { orderId: u.order.id, from: stage.from, actorId: null, at: now })));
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
    if (u.linkFound && linkFirst) {
      const url = u.linkFound;
      await tx.workEvent.create({ data: { projectId: p.id, orderId: u.order.id, type: 'INSTRUCTION_SHEET', actorId: null, meta: { url, orderId: u.order.id, orderNumber: label }, createdAt: now } });
      // The same line in the project group when chat is on; a job run has no sender, as for a new order.
      if (actorId) {
        const orderId = u.order.id;
        afterCommit.push(async () => {
          try {
            const group = await prisma.conversation.findUnique({ where: { projectId: p.id }, select: { id: true } });
            if (group) await postSystemMessage({ conversationId: group.id, senderId: actorId, clientId: `kam-instruction-found-${orderId}`, body: orderBotLine(label, url) });
          } catch (err) {
            console.error('Posting the found instruction sheet line failed', p.id, (err as Error).message);
          }
        });
      }
    }
    if (u.renamed) {
      await writeAudit(tx, {
        entity: 'ORDER',
        entityId: u.order.id,
        action: 'UPDATE',
        actorId,
        changes: { orderKey: [u.renamed.fromKey, u.renamed.toKey], orderNumber: [u.renamed.fromNumber, u.renamed.toNumber] },
        meta: { projectId: p.id, kind: 'ORDER_NUMBER_CHANGED', trigger: input.trigger },
      });
    }
  }

  for (const g of plan.adds.filter(wanted)) {
    if (await isDuplicate(g.key)) continue;
    const m = g.merged;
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
          // ADR 0106: one thread, one team.
          deliveredByTeamId: p.teamId,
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
    const url = m.instructionUrl ?? null;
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
    // ADR 0158: with no Instruction Sheet yet, the same line says so.
    await tx.workEvent.create({ data: { projectId: p.id, orderId: order.id, type: 'INSTRUCTION_SHEET', actorId: null, meta: { url, orderId: order.id, orderNumber: label, ...(url ? {} : { missing: true }) }, createdAt: now } });
    if (p.teamId) await onOrderTeamGiven(tx, order.id, now);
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
          if (group) await postSystemMessage({ conversationId: group.id, senderId: actorId, clientId: `kam-order-${a.id}`, body: a.url ? orderBotLine(a.orderNumber, a.url) : NO_SHEET_LINE });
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
export const createImportOrders = async (tx: Tx, projectId: string, teamId: string | null, rows: readonly KeyRow[], sourceId: string, actorId: string | null, now: Date): Promise<string | null> => {
  const made: string[] = [];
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
        deliveredByTeamId: teamId,
        kamStatus,
        opsStage: isClosedStatus(kamStatus) ? 'DONE' : 'TODO',
        sourceId,
        sheetRow: g.latestSheetRow,
        lastSyncedAt: now,
      },
      select: { id: true },
    });
    await writeAudit(tx, { entity: 'ORDER', entityId: order.id, action: 'ORDER_ADD', actorId, meta: { projectId, orderKey: g.key, orderNumber: m.latest.orderNumber, trigger: 'IMPORT' } });
    made.push(order.id);
  }
  const current = await recomputeCurrentOrder(tx, projectId);
  // ADR 0158: a team read with the order is a team given.
  if (teamId) for (const id of made) await onOrderTeamGiven(tx, id, now);
  return current;
};

// ───────────────────────── The 5-minute job ─────────────────────────

/** ADR 0120: an order the sync updated, with where it is, for the sync log. */
export type SyncedOrder = UpdatedOrder & { projectId: string; teamId: string | null; client: string; profile: string | null };
export type JobOrderCounts = {
  projects: number;
  added: number;
  blocked: number;
  statusChanged: number;
  datesChanged: number;
  filled: number;
  failed: number;
  updated: SyncedOrder[];
  /** ADR 0143: tip rows counted, changed and taken back. */
  tips?: TipCounts;
  /** Needs-a-team §C: teams the sheet's Delivered By gave, "differs" issues raised and cleared, Why texts changed. */
  teams?: DeliveredByCounts;
};

/**
 * The job's part (ADR 0060 §3.3): the tab it has just read, grouped by client + profile. Only projects whose orders
 * need a change open a transaction; each project is its own transaction under the KAM lock, so one failure never
 * stops the rest. Never creates a project.
 */
export const syncOrdersFromTab = async (sourceId: string, rows: string[][], columns: ColumnMap, now: Date, brief = false, lookups?: Lookups): Promise<JobOrderCounts> => {
  const counts: JobOrderCounts = { projects: 0, added: 0, blocked: 0, statusChanged: 0, datesChanged: 0, filled: 0, failed: 0, updated: [] };
  const look = lookups ?? (await loadLookups());
  const byKey = new Map<string, KeyRow[]>();
  rows.slice(1).forEach((raw, i) => {
    const parsed = parseRow(raw, columns, look);
    if (parsed.kind !== 'row') return;
    byKey.set(parsed.row.projectKey, [...(byKey.get(parsed.row.projectKey) ?? []), { row: parsed.row, sheetRow: i + 2 }]);
  });
  if (byKey.size === 0) return counts;

  // ADR 0143: tip rows first, so the order values planned below already hold them. A failure here never stops the sync.
  const allGroups = orderGroupsOf([...byKey.values()].flat());
  const sheetKeys = new Set(allGroups.map((g) => g.key));
  try {
    counts.tips = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
        return syncTips(tx, sourceId, allGroups, now, rows);
      },
      { timeout: 60_000, maxWait: 60_000 },
    );
  } catch (err) {
    console.error('Counting KAM tip rows failed', (err as Error).message);
  }

  const found = await prisma.project.findMany({
    where: { projectKey: { in: [...byKey.keys()] }, orders: { some: {} } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, projectKey: true, createdAt: true },
  });
  // ADR 0106: a client may have several threads; each one's own orders follow the sheet. New orders never come in here.
  const ids = found.map((f) => f.id);
  const orders = await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { ...orderSelect, projectId: true } });
  const ordersOf = new Map<string, ExistingOrder[]>();
  for (const o of orders) ordersOf.set(o.projectId, [...(ordersOf.get(o.projectId) ?? []), o]);

  const todo = found.filter((f) => {
    return planOrders(ordersOf.get(f.id) ?? [], byKey.get(f.projectKey) ?? [], brief, { sourceId, sheetKeys }).updates.length > 0;
  });
  if (todo.length > 0) await syncTodo(todo, byKey, sourceId, rows, sheetKeys, brief, now, counts);

  // Needs-a-team §C: the main orders' Delivered By, after their numbers and values are in step. Never stops the sync.
  try {
    counts.teams = await syncDeliveredBy(sourceId, byKey, now, rows);
  } catch (err) {
    console.error('Reading Delivered By from KAM failed', (err as Error).message);
  }
  // ADR 0158 rule 3: every sync, an NRA order of this tab that has a team becomes WIP. A failure is retried next sync.
  try {
    const promoted = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
        return promoteTeamedNra(tx, ids, sheetKeys, normaliseOrderKey, now);
      },
      { timeout: 60_000, maxWait: 60_000 },
    );
    counts.statusChanged += promoted.length;
  } catch (err) {
    console.error('NRA → WIP for teamed orders failed', (err as Error).message);
  }
  return counts;
};

const syncTodo = async (
  todo: { id: string; projectKey: string }[],
  byKey: ReadonlyMap<string, KeyRow[]>,
  sourceId: string,
  rows: string[][],
  sheetKeys: ReadonlySet<string>,
  brief: boolean,
  now: Date,
  counts: JobOrderCounts,
): Promise<void> => {

  const tree = await getOrgTree();
  for (const f of todo) {
    try {
      const res = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
          const project = await tx.project.findUnique({ where: { id: f.id }, select: syncProjectSelect });
          if (!project) return null;
          const res = await syncProjectOrders(tx, tree, { project, rows: byKey.get(f.projectKey) ?? [], sourceId, actorId: null, trigger: 'JOB', brief, sheetKeys, tabRows: rows, now });
          return { ...res, teamId: project.teamId };
        },
        { timeout: 60_000, maxWait: 60_000 },
      );
      if (!res) continue;
      const first = (byKey.get(f.projectKey) ?? [])[0]?.row;
      for (const u of res.updated) {
        counts.updated.push({ ...u, projectId: f.id, teamId: res.teamId, client: first?.clientUserId ?? f.projectKey, profile: first?.profileName || null });
      }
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
};

/** Never throws; a failure is logged and the job goes on. */
export const syncOrdersFromTabSafely = async (sourceId: string, rows: string[][], columns: ColumnMap, now: Date, brief = false): Promise<JobOrderCounts | null> => {
  try {
    return await syncOrdersFromTab(sourceId, rows, columns, now, brief);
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
 * POST /work/kam-import/order (ADR 0106, "Create new thread"): the client and profile are in the portal already and the
 * sheet has orders the portal does not. Each one becomes a new thread, or joins the thread of the team its Delivered By
 * names. The import permission, and the sheet is read again first.
 */
export const addOrderToProject = async (actor: Actor, tree: OrgTree, body: AddOrderBody): Promise<AddOrderResult> => {
  requireImporter(actor, tree);
  const tab = await readCurrentTab();
  await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
  const lookups = await loadLookups();
  const key = projectKeyOf(body.clientUserId, body.profileName);
  const now = new Date();

  const placed = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      const project = await tx.project.findFirst({ where: { projectKey: key }, orderBy: { createdAt: 'asc' }, select: { profileId: true } });
      if (!project) throw new AppError(404, NO_PROJECT);
      const profiles = await loadProfiles(tx);
      const [g] = groupsOf(tab, { ...lookups, profiles: profiles.byKey }, (r) => r.projectKey === key);
      if (!g) throw new AppError(404, ROW_GONE);
      await requireOwnProfile(tx, actor, tree, g.latest.row.profileId ?? project.profileId);
      const named = (o: Group) => !!body.orderNumber && (o.key === normaliseOrderNumber(body.orderNumber) || o.merged.latest.orderNumber === body.orderNumber);
      const asked = orderGroupsOf(g.rows).filter((o) => !body.orderNumber || named(o));
      if (asked.length === 0) throw new AppError(404, ROW_GONE);
      const known = await keysInPortal(tx, key);
      const news = asked.filter((o) => !known.has(o.key) && (!!body.orderNumber || worthAThread(o)));
      if (news.length === 0) throw new AppError(409, ALREADY_IN);
      const ready = news.filter((o) => missingOf(o.latest).length === 0);
      if (ready.length === 0) throw new AppError(422, fillFirst(missingOf(news[0].latest)));
      return { g, ...(await placeOrders(tx, tree, tab, g, ready, profiles, actor.id, now)) };
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  if (placed.projects.length === 0) throw new AppError(409, placed.held[0]?.reason ?? ALREADY_IN);
  await placed.publish();
  // ADR 0118: a row in the sync log, started by this person.
  const log = emptyImportLog();
  addPlaced(log, placed.g, placed);
  await logImportRun({ startedAt: now, trigger: 'MANUAL', userId: actor.id, log, message: 'New order from KAM' });
  const client = body.clientUserId;
  return {
    project: placed.projects[0],
    added: placed.orders.map((o) => ({ id: o.id, orderNumber: o.orderNumber })),
    message: placed.orders.map((o) => (o.joined ? `Order #${o.orderNumber} added to ${client}.` : `New thread created for order #${o.orderNumber}.`)).join(' '),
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
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { projectKey: true, teamId: true, orders: { select: orderSelect } } });
  // ADR 0106: only an order the sheet gives to this thread's team waits here.
  if (!p || !p.teamId || p.orders.length === 0) return [];
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (!source) return [];
  const tab = mirrorTabOf(await prisma.kamRow.findMany({ where: { sourceId: source.id, projectKey: p.projectKey }, select: { sheetRow: true, values: true } }));
  if (!tab) return [];
  const [lookups, known] = await Promise.all([loadLookups(), keysInPortal(prisma, p.projectKey)]);
  const rows: KeyRow[] = tab.rows.flatMap(({ raw, sheetRow }) => {
    const parsed = parseRow(raw, tab.columns, lookups);
    return parsed.kind === 'row' ? [{ row: parsed.row, sheetRow }] : [];
  });
  return planOrders(p.orders, rows, false, { sourceId: source.id }).blocked.filter((b) => !known.has(b.group.key) && !tipMainKeyOf(b.group.key) && b.group.latest.team?.teamId === p.teamId).map((b) => ({ orderNumber: b.group.merged.latest.orderNumber ?? b.group.key, missing: b.missing }));
};
