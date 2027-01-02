import { randomUUID } from 'node:crypto';
import type { Prisma, TicketType } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { TURN_TIMERS } from '../../config/turn';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { queueFanout, REALTIME_EVENT } from '../Notification/notification.fanout';
import { notify } from '../Notification/notification.service';
import { actingSide, workScope, type Side } from '../Work/work.access';
import { noticeProjectSelect, projectEventPeople } from '../Work/work.notify';
import { keepNotHeld } from '../Work/work.holding';
import { canLeadTeam } from '../Work/work.assign';
import { loadProject, sidesOf } from '../Work/work.service';
import { moveTurn } from '../Work/work.turn';
import { requestInfoClosed, requestInfoOpened, type Announce } from '../Work/work.stage';
import {
  durationText,
  FIRST_STEP_HOURS,
  ONLY_MANAGER,
  ONLY_OWNER,
  TICKET_CLOSED_ALREADY,
  TICKET_NAME,
  TICKET_NOT_FOUND,
  TICKET_OF_KIND,
  VIEW_ONLY,
  REOPEN_ONLY_ISSUE,
  REOPEN_ONLY_SALES,
  REOPEN_TOO_LATE,
  type PersonTicketType,
} from './ticket.constant';
import { readHours } from './ticket.hours';
import { opsTeamOf, ownerOf, ownersOf, ownerSelect, type TicketOwner } from './ticket.owner';
import { assignedToWhere } from '../Work/work.assignees';
import { pendingSteps } from './ticket.timer.service';

// T-290 / ADR 0060 §6.1: Request info, Client issue and Client wants update open a ticket in the posting
// transaction. It closes when its owner (worked out each time, ticket.owner.ts) posts on it, or presses Resolve.
// Every open and close writes a log line, an audit row and, after commit, an ids-only live event.

type Tx = Prisma.TransactionClient;
type AfterCommit = () => Promise<void>;

const MINUTE = 60_000;
const MAX_HOURS = 24 * 30;
/** One-tap requests carry no text and a Client issue starts its own ticket, so none of them answers a ticket. */
const NOT_A_REPLY = new Set(['CLIENT_WANTS_UPDATE', 'ASK_FEEDBACK', 'CLIENT_ISSUE', 'QUICK_UPDATE']);
/** v4 data model: a system ticket closes when its cause ends (assigned, QC passed or sent back, ...), never on a reply. */
export const SYSTEM_TICKET_TYPES = ['NEW_ORDER_UNASSIGNED', 'QC_WAITING', 'NO_DAILY_LOG', 'CLIENT_UPDATE_DUE'] as const;
const SYSTEM_TYPES = new Set<string>(SYSTEM_TICKET_TYPES);
export const SYSTEM_TICKET_RESOLVE = 'You cannot do this. Ask your Lead.';
const PORTAL_BOT = 'Portal Bot';

/**
 * T-295 hook: Request info moves the order's Ops stage to Waiting on Sales and back when the ticket closes. The stage
 * machine lives in work.stage.ts. They run inside the ticket transaction.
 */
export const ticketStageHooks = {
  // The stage.changed event joins the ticket's own after-commit step, so it goes out only once the transaction commits.
  requestInfoOpened: (tx: Tx, orderId: string | null): Promise<Announce | null> => requestInfoOpened(tx, orderId),
  requestInfoClosed: (tx: Tx, orderId: string | null): Promise<Announce | null> => requestInfoClosed(tx, orderId),
};

const ticketSelect = {
  ...ownerSelect,
  projectId: true,
  orderId: true,
  itemId: true,
  type: true,
  status: true,
  openedAt: true,
  openedById: true,
  dueAt: true,
  closedAt: true,
  project: { select: { teamId: true, name: true, clientUserId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const;
type TicketRow = Prisma.TicketGetPayload<{ select: typeof ticketSelect }>;

const nameOf = async (db: Tx | typeof prisma, id: string): Promise<string> =>
  (await db.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'Someone';

/** The same log line shape as Work's logEvent (kept here so the Work module can import this one). */
const logTicketEvent = async (
  tx: Tx,
  e: { projectId: string; itemId: string | null; orderId?: string | null; type: 'TICKET_OPENED' | 'TICKET_CLOSED'; actorId: string | null; side: Side | null; meta: Record<string, unknown> },
  at: Date,
) => {
  await tx.workEvent.create({
    data: { projectId: e.projectId, itemId: e.itemId, orderId: e.orderId ?? null, type: e.type, actorId: e.actorId, meta: { side: e.side, ...e.meta } as Prisma.InputJsonValue, createdAt: at },
  });
  await tx.project.update({ where: { id: e.projectId }, data: { workActivityAt: at } });
};

/** Hours to the first step from `sla.*`; a missing or broken value falls back to the spec's starting value. */
export const firstStepHours = async (db: Pick<Tx, 'appSetting'>, type: PersonTicketType): Promise<number> => {
  // ADR 0070 §7: the Client issue timers live in the turn config file.
  if (type === 'CLIENT_ISSUE') return TURN_TIMERS.clientIssue.reminderHours;
  const { key, fallback } = FIRST_STEP_HOURS[type];
  const row = await db.appSetting.findUnique({ where: { key }, select: { value: true } });
  const n = typeof row?.value === 'number' ? row.value : NaN;
  return Number.isFinite(n) && n > 0 && n <= MAX_HOURS ? n : fallback;
};

/**
 * ticket.opened / ticket.closed: ids only, to the project's people on both sides plus the owner and the opener.
 * `sides` narrows the project's people (QC waiting is Operation's only: Sales never hears of a held item, ADR 0072).
 */
const queueTicketEvent = (type: string, ticketId: string, projectId: string, extra: (string | null | undefined)[], sides?: Side[]): AfterCommit => async () => {
  try {
    const [tree, p] = await Promise.all([getOrgTree(), prisma.project.findUnique({ where: { id: projectId }, select: noticeProjectSelect })]);
    if (!p) return;
    const ids = new Set<string>([...(await projectEventPeople(prisma, tree, p, sides)), ...extra.filter((x): x is string => !!x)]);
    await queueFanout({ userIds: [...ids], event: { type, ticketId, projectId } });
  } catch (err) {
    console.error('Queueing the ticket event failed', ticketId, (err as Error).message);
  }
};

const ownerLabel = (o: TicketOwner): string => o.name ?? (o.via === 'SALES_LEAD' ? 'Sales Lead' : 'Ops Lead');

// ───────────────────────── Open ─────────────────────────

/**
 * Opens the ticket of a Request info, Client issue or Client wants update item, inside the posting transaction.
 * Returns what to run after commit, or null for a kind that opens no ticket.
 */
export const openTicketForItem = async (
  tx: Tx,
  item: { id: string; projectId: string; kind: string; fromSide: Side; orderId: string | null },
  actorId: string,
  at: Date,
): Promise<{ ticketId: string; publish: AfterCommit } | null> => {
  const def = TICKET_OF_KIND[item.kind];
  if (!def || def.ownerSide === item.fromSide) return null;
  const project = await tx.project.findUniqueOrThrow({ where: { id: item.projectId }, select: { profileId: true, currentOrderId: true } });
  const orderId = item.orderId ?? project.currentOrderId;
  const hours = await firstStepHours(tx, def.type);
  const ticket = await tx.ticket.create({
    data: {
      projectId: item.projectId,
      orderId,
      itemId: item.id,
      type: def.type,
      ownerSide: def.ownerSide,
      profileId: def.ownerSide === 'SALES' ? project.profileId : null,
      openedAt: at,
      openedById: actorId,
      dueAt: new Date(at.getTime() + hours * 60 * MINUTE),
    },
    select: ownerSelect,
  });
  const owner = await ownerOf(tx, ticket);
  const name = TICKET_NAME[def.type];
  await logTicketEvent(tx, {
    projectId: item.projectId,
    itemId: item.id,
    type: 'TICKET_OPENED',
    actorId,
    side: item.fromSide,
    meta: { ticketId: ticket.id, type: def.type, ownerSide: def.ownerSide, ownerId: owner.userId, ownerName: owner.name, line: `${name} ticket opened for ${ownerLabel(owner)}` },
  }, at);
  await writeAudit(tx, {
    entity: 'TICKET',
    entityId: ticket.id,
    action: 'CREATE',
    actorId,
    meta: { projectId: item.projectId, itemId: item.id, orderId, type: def.type, ownerSide: def.ownerSide, profileId: ticket.profileId, hours },
  });
  const stage = def.type === 'REQUEST_INFO' ? await ticketStageHooks.requestInfoOpened(tx, orderId) : null;
  const event = queueTicketEvent(REALTIME_EVENT.TICKET_OPENED, ticket.id, item.projectId, [...owner.userIds, actorId]);
  return {
    ticketId: ticket.id,
    publish: async () => {
      await stage?.publish();
      await event();
    },
  };
};

// ───────────────────────── Close ─────────────────────────

/** REPLY and RESOLVE by the owner; CAUSE when what the ticket waited for happened (QC pass, KAM Delivered). */
type CloseHow = 'REPLY' | 'RESOLVE' | 'CAUSE';

/** Closes one open ticket, guarded on its status. Returns null when it was closed meanwhile. A null actor is the system. */
const closeTicket = async (tx: Tx, t: TicketRow, actorId: string | null, side: Side | null, how: CloseHow, at: Date, replyItemId: string | null): Promise<AfterCommit | null> => {
  const { count } = await tx.ticket.updateMany({ where: { id: t.id, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: at, closedById: actorId } });
  if (count !== 1) return null;
  const byName = actorId ? await nameOf(tx, actorId) : PORTAL_BOT;
  const afterMinutes = Math.max(0, Math.round((at.getTime() - t.openedAt.getTime()) / MINUTE));
  const name = TICKET_NAME[t.type];
  await logTicketEvent(tx, {
    projectId: t.projectId,
    itemId: t.itemId,
    type: 'TICKET_CLOSED',
    actorId,
    side,
    // ADR 0070 §9: a resolved Client issue is one of the three grey lines of the thread body.
    meta: { ticketId: t.id, type: t.type, afterMinutes, by: byName, how, replyItemId, line: how === 'RESOLVE' && t.type === 'CLIENT_ISSUE' ? `Resolved by ${byName}` : `Ticket closed by ${byName} · ${durationText(afterMinutes)}` },
  }, at);
  await writeAudit(tx, {
    entity: 'TICKET',
    entityId: t.id,
    action: how === 'RESOLVE' ? 'RESOLVE' : 'STATUS_CHANGE',
    actorId,
    meta: { projectId: t.projectId, type: t.type, ownerSide: t.ownerSide, how, replyItemId, afterMinutes },
  });
  const stage = t.type === 'REQUEST_INFO' ? await ticketStageHooks.requestInfoClosed(tx, t.orderId) : null;
  // v4 UI wording, Notifications: "Ticket closed" to the person who opened it (not for a system close).
  let sent: { publish: AfterCommit } | null = null;
  if (actorId && t.openedById && t.openedById !== actorId) {
    const client = t.project.clientUserId;
    const text = `${byName} answered your ${name} on ${client}`;
    sent = await notify(
      tx,
      [t.openedById],
      NOTIFICATION_TYPE.TICKET_CLOSED,
      { projectId: t.projectId, itemId: t.itemId, ticketId: t.id, ticketType: t.type, text, projectName: t.project.name, clientName: client, byId: actorId, actorName: byName, time: at.toISOString() },
      { push: { userIds: [t.openedById], notice: { title: `${client} · Ticket closed`, body: text, tag: `ticket-${t.id}`, url: `/my-work?project=${t.projectId}${t.itemId ? `&item=${t.itemId}` : ''}`, type: NOTIFICATION_TYPE.TICKET_CLOSED } } },
    );
  }
  const event = queueTicketEvent(REALTIME_EVENT.TICKET_CLOSED, t.id, t.projectId, [t.openedById, actorId]);
  return async () => {
    await stage?.publish();
    try {
      await sent?.publish();
    } catch (err) {
      console.error('Sending the ticket closed notice failed', t.id, (err as Error).message);
    }
    await event();
  };
};

/**
 * A post on the project closes the open tickets of the poster's side that the poster owns now: Sales tickets on the
 * project's profile, Operation tickets on the posted item's order. A post by anyone else closes nothing. Runs inside
 * the posting transaction; returns what to run after commit and how many log lines it wrote.
 */
export const closeTicketsOnReply = async (
  tx: Tx,
  post: { projectId: string; orderId: string | null; itemId: string; kind: string; side: Side; actorId: string; at: Date },
): Promise<{ publish: AfterCommit[]; events: number }> => {
  // T-298: a post that is the cause a system ticket waited for closes it: a Daily log closes No daily log on its order,
  // a Sales client update closes Client update due on the project. The poster closes it, whoever owns it.
  const causeIds =
    post.side === 'OPERATION' && post.kind === 'DAILY_LOG' && post.orderId
      ? (await tx.ticket.findMany({ where: { orderId: post.orderId, type: 'NO_DAILY_LOG', status: 'OPEN' }, select: { id: true } })).map((t) => t.id)
      : post.side === 'SALES' && (CLIENT_UPDATE_KINDS as readonly string[]).includes(post.kind)
        ? (await tx.ticket.findMany({ where: { projectId: post.projectId, type: 'CLIENT_UPDATE_DUE', status: 'OPEN' }, select: { id: true } })).map((t) => t.id)
        : [];
  const byCause = await closeTicketsByCause(tx, causeIds, post.actorId, post.side, post.at);
  if (NOT_A_REPLY.has(post.kind)) return { publish: byCause, events: byCause.length };
  const open = await tx.ticket.findMany({
    where: {
      projectId: post.projectId,
      status: 'OPEN',
      ownerSide: post.side,
      // ADR 0070 §4: a Client issue stays open until Resolve and Request delivery until the proof, whatever the turn;
      // only the old per-message tickets still close on a reply (none open after the T-333 migration).
      type: { in: ['REQUEST_INFO', 'CLIENT_WANTS_UPDATE'] },
      ...(post.side === 'OPERATION' && post.orderId ? { OR: [{ orderId: post.orderId }, { orderId: null }] } : {}),
    },
    select: ticketSelect,
    orderBy: { openedAt: 'asc' },
  });
  if (open.length === 0) return { publish: byCause, events: byCause.length };
  const owners = await ownersOf(tx, open);
  const publish: AfterCommit[] = [...byCause];
  for (const t of open) {
    if (!owners.get(t.id)?.userIds.includes(post.actorId)) continue;
    const done = await closeTicket(tx, t, post.actorId, post.side, 'REPLY', post.at, post.itemId);
    if (done) publish.push(done);
  }
  return { publish, events: publish.length };
};

// ───────────────────────── Tickets an action opens (T-296) ─────────────────────────

export type OrderTicketType = 'QC_WAITING' | 'REQUEST_DELIVERY';

/**
 * T-296: Submit for QC opens QC_WAITING (Operation side, system: no opener) and QC pass opens REQUEST_DELIVERY (Sales
 * side, for the profile holder, opened by the person who passed it). The first step's hours come from `sla.*`. One open
 * ticket of each type per order: a second call returns the open one and writes nothing. `ownerName` names the owner in
 * the log line when the caller knows better than ownerOf (QC waiting is always the Ops Lead's).
 */
export const openOrderTicket = async (
  tx: Tx,
  o: { projectId: string; orderId: string; type: OrderTicketType; actorId: string; at: Date; ownerName?: string | null; extra?: (string | null)[]; itemId?: string | null },
): Promise<{ ticketId: string; created: boolean; owner: TicketOwner; publish: AfterCommit }> => {
  const ownerSide: Side = o.type === 'REQUEST_DELIVERY' ? 'SALES' : 'OPERATION';
  const existing = async () => {
    const open = await tx.ticket.findFirst({ where: { orderId: o.orderId, type: o.type, status: 'OPEN' }, select: ownerSelect });
    return open ? { ticketId: open.id, created: false, owner: await ownerOf(tx, open), publish: async () => undefined } : null;
  };
  const before = await existing();
  if (before) return before;
  const project = await tx.project.findUniqueOrThrow({ where: { id: o.projectId }, select: { profileId: true } });
  const due = pendingSteps({ type: o.type, openedAt: o.at, steps: [] }, await readHours(tx))[0]?.at ?? null;
  // T-298: QC waiting sits under the one-open-system-ticket index; a parallel open loses quietly (ON CONFLICT DO NOTHING).
  const id = randomUUID();
  const { count } = await tx.ticket.createMany({
    data: [
      {
        id,
        projectId: o.projectId,
        orderId: o.orderId,
        itemId: o.itemId ?? null,
        type: o.type,
        ownerSide,
        profileId: ownerSide === 'SALES' ? project.profileId : null,
        openedAt: o.at,
        openedById: o.type === 'REQUEST_DELIVERY' ? o.actorId : null,
        dueAt: due,
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) {
    const other = await existing();
    if (other) return other;
    throw new AppError(409, 'This order changed. Reload and check it again.');
  }
  const ticket = await tx.ticket.findUniqueOrThrow({ where: { id }, select: ownerSelect });
  const owner = await ownerOf(tx, ticket);
  const name = o.ownerName ?? ownerLabel(owner);
  await logTicketEvent(tx, {
    projectId: o.projectId,
    itemId: o.itemId ?? null,
    orderId: o.orderId,
    type: 'TICKET_OPENED',
    actorId: o.actorId,
    side: 'OPERATION',
    meta: { ticketId: ticket.id, orderId: o.orderId, type: o.type, ownerSide, ownerId: owner.userId, ownerName: name, line: `${TICKET_NAME[o.type]} ticket opened for ${name}` },
  }, o.at);
  await writeAudit(tx, {
    entity: 'TICKET',
    entityId: ticket.id,
    action: 'CREATE',
    actorId: o.actorId,
    meta: { projectId: o.projectId, orderId: o.orderId, type: o.type, ownerSide, profileId: ticket.profileId, dueAt: due?.toISOString() ?? null },
  });
  return { ticketId: ticket.id, created: true, owner, publish: queueTicketEvent(REALTIME_EVENT.TICKET_OPENED, ticket.id, o.projectId, [...owner.userIds, o.actorId, ...(o.extra ?? [])], o.type === 'QC_WAITING' ? ['OPERATION'] : undefined) };
};

/**
 * Closes the order's open tickets of these types because their cause ended: QC pass or Send back closes QC_WAITING
 * (actor = the Lead), KAM Delivered closes REQUEST_DELIVERY (actor null = Portal Bot). Returns the after-commit steps.
 */
export const closeOrderTickets = async (tx: Tx, orderId: string, types: TicketType[], actorId: string | null, at: Date): Promise<AfterCommit[]> => {
  const open = await tx.ticket.findMany({ where: { orderId, status: 'OPEN', type: { in: types } }, select: ticketSelect });
  const out: AfterCommit[] = [];
  for (const t of open) {
    const done = await closeTicket(tx, t, actorId, actorId ? 'OPERATION' : null, 'CAUSE', at, null);
    if (done) out.push(done);
  }
  return out;
};

// ───────────────────────── Escalation (T-325) ─────────────────────────

export const ESCALATION_OPEN = 'This order is already escalated.';
export const NO_MANAGER = "This team's service line has no Operation Manager yet.";

/**
 * T-325 / ADR 0068 §7: a Lead escalates an order to the Operation Manager (the Head of the service line above the
 * team). Operation side, no timers; one open escalation per order (checked under the order row lock). Only that
 * Manager or the Super Admin closes it (resolve). The caller checks who may open it.
 */
export const openEscalationTicket = async (
  tx: Tx,
  o: { projectId: string; orderId: string; actorId: string; at: Date; note: string | null },
): Promise<{ ticketId: string; owner: TicketOwner; publish: AfterCommit }> => {
  await tx.$executeRaw`SELECT 1 FROM "orders" WHERE "id" = ${o.orderId}::uuid FOR UPDATE`;
  const open = await tx.ticket.findFirst({ where: { orderId: o.orderId, type: 'ESCALATION', status: 'OPEN' }, select: { id: true } });
  if (open) throw new AppError(409, ESCALATION_OPEN);
  const ticket = await tx.ticket.create({
    data: { projectId: o.projectId, orderId: o.orderId, type: 'ESCALATION', ownerSide: 'OPERATION', openedAt: o.at, openedById: o.actorId, dueAt: null },
    select: ownerSelect,
  });
  const owner = await ownerOf(tx, ticket);
  if (!owner.userId) throw new AppError(409, NO_MANAGER);
  const byName = await nameOf(tx, o.actorId);
  await logTicketEvent(tx, {
    projectId: o.projectId,
    itemId: null,
    orderId: o.orderId,
    type: 'TICKET_OPENED',
    actorId: o.actorId,
    side: 'OPERATION',
    meta: { ticketId: ticket.id, orderId: o.orderId, type: 'ESCALATION', ownerSide: 'OPERATION', ownerId: owner.userId, ownerName: owner.name, note: o.note, line: `Escalated to ${ownerLabel(owner)} by ${byName}` },
  }, o.at);
  await writeAudit(tx, {
    entity: 'TICKET',
    entityId: ticket.id,
    action: 'CREATE',
    actorId: o.actorId,
    meta: { projectId: o.projectId, orderId: o.orderId, type: 'ESCALATION', ownerSide: 'OPERATION', ownerId: owner.userId },
  });
  return { ticketId: ticket.id, owner, publish: queueTicketEvent(REALTIME_EVENT.TICKET_OPENED, ticket.id, o.projectId, [...owner.userIds, o.actorId]) };
};

// ───────────────────────── System tickets the minute job opens (T-298) ─────────────────────────

export type JobTicketType = 'NEW_ORDER_UNASSIGNED' | 'NO_DAILY_LOG' | 'CLIENT_UPDATE_DUE';

/**
 * T-298: opens one system ticket for the job, in the caller's transaction. No opener and no actor (Portal Bot). The
 * partial unique index `tickets_one_open_system_per_order` keeps one open ticket per order and type: when another run
 * opened it first, the insert does nothing (ON CONFLICT DO NOTHING) and this returns null, writing nothing else.
 * `openedAt` is the time the ticket counts from (the order's creation, or the reminder time for the two timed ones).
 */
export const openSystemTicket = async (
  tx: Tx,
  o: { projectId: string; orderId: string; type: JobTicketType; openedAt: Date; at: Date },
): Promise<{ ticketId: string; owner: TicketOwner; publish: AfterCommit } | null> => {
  const ownerSide: Side = o.type === 'CLIENT_UPDATE_DUE' ? 'SALES' : 'OPERATION';
  const project = await tx.project.findUniqueOrThrow({ where: { id: o.projectId }, select: { profileId: true } });
  const due = pendingSteps({ type: o.type, openedAt: o.openedAt, steps: [] }, await readHours(tx))[0]?.at ?? null;
  const id = randomUUID();
  const { count } = await tx.ticket.createMany({
    data: [{ id, projectId: o.projectId, orderId: o.orderId, type: o.type, ownerSide, profileId: ownerSide === 'SALES' ? project.profileId : null, openedAt: o.openedAt, openedById: null, dueAt: due }],
    skipDuplicates: true,
  });
  if (count === 0) return null;
  const ticket = await tx.ticket.findUniqueOrThrow({ where: { id }, select: ownerSelect });
  const owner = await ownerOf(tx, ticket);
  const name = ownerLabel(owner);
  await logTicketEvent(tx, {
    projectId: o.projectId,
    itemId: null,
    orderId: o.orderId,
    type: 'TICKET_OPENED',
    actorId: null,
    side: ownerSide,
    meta: { ticketId: id, orderId: o.orderId, type: o.type, ownerSide, ownerId: owner.userId, ownerName: name, system: true, line: `${TICKET_NAME[o.type]} ticket opened for ${name}` },
  }, o.at);
  await writeAudit(tx, {
    entity: 'TICKET',
    entityId: id,
    action: 'CREATE',
    actorId: null,
    meta: { projectId: o.projectId, orderId: o.orderId, type: o.type, ownerSide, profileId: ticket.profileId, openedAt: o.openedAt.toISOString(), dueAt: due?.toISOString() ?? null, system: true },
  });
  return { ticketId: id, owner, publish: queueTicketEvent(REALTIME_EVENT.TICKET_OPENED, id, o.projectId, owner.userIds) };
};

/** T-298: closes these open tickets because their cause ended. A null actor is the Portal Bot (the minute job). */
export const closeTicketsByCause = async (tx: Tx, ids: string[], actorId: string | null, side: Side | null, at: Date): Promise<AfterCommit[]> => {
  if (ids.length === 0) return [];
  const open = await tx.ticket.findMany({ where: { id: { in: ids }, status: 'OPEN' }, select: ticketSelect });
  const out: AfterCommit[] = [];
  for (const t of open) {
    const done = await closeTicket(tx, t, actorId, side, 'CAUSE', at, null);
    if (done) out.push(done);
  }
  return out;
};

/** T-298: what a Sales post counts as a client update (Client update due closes on it). */
export const CLIENT_UPDATE_KINDS = ['CLIENT_MESSAGE', 'MEETING'] as const;

// ───────────────────────── Reads ─────────────────────────

const view = (t: TicketRow, owner: TicketOwner | undefined, now: Date) => {
  const minutesLeft = t.dueAt ? Math.round((t.dueAt.getTime() - now.getTime()) / MINUTE) : null;
  return {
    id: t.id,
    projectId: t.projectId,
    projectName: t.project.name,
    orderId: t.orderId,
    itemId: t.itemId,
    type: t.type,
    name: TICKET_NAME[t.type],
    ownerSide: t.ownerSide,
    status: t.status,
    openedAt: t.openedAt,
    ageMinutes: Math.max(0, Math.round((now.getTime() - t.openedAt.getTime()) / MINUTE)),
    dueAt: t.dueAt,
    minutesLeft,
    late: minutesLeft !== null && minutesLeft < 0,
    closedAt: t.closedAt,
    owner: owner ? { userId: owner.userId, userIds: owner.userIds, name: owner.name, via: owner.via } : null,
    ownerLine: owner?.line ?? null,
  };
};
export type TicketView = ReturnType<typeof view>;

const views = async (rows: TicketRow[], now = new Date()): Promise<TicketView[]> => {
  const owners = await ownersOf(prisma, rows);
  return rows.map((t) => view(t, owners.get(t.id), now));
};

/** Open tickets of one project, oldest first, for anyone who may see the project (404 otherwise). */
export const listForProject = async (actor: Actor, tree: OrgTree, projectId: string) => {
  await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  const rows = await prisma.ticket.findMany({ where: { projectId, status: 'OPEN' }, select: ticketSelect, orderBy: { openedAt: 'asc' } });
  return { tickets: await views(rows) };
};

/**
 * Home cards: the open tickets the caller owns now, and how many open tickets sit with the teams the caller leads
 * (Head of the profile's Sales team or of the order's Operation team).
 */
export const listMine = async (actor: Actor) => {
  const heads = actor.memberships.filter((m) => m.position === 'HEAD').map((m) => m.unitId);
  const held = (await prisma.profileHold.findMany({ where: { userId: actor.id, endedAt: null }, select: { profileId: true } })).map((h) => h.profileId);
  const or: Prisma.TicketWhereInput[] = [{ ownerSide: 'OPERATION', order: assignedToWhere(actor.id) }];
  if (held.length) or.push({ ownerSide: 'SALES', profileId: { in: held } });
  if (heads.length) {
    // T-325: escalations wait on the Head of the service line; the owner filter below keeps only the caller's.
    or.push({ ownerSide: 'OPERATION', type: 'ESCALATION' });
    or.push(
      { ownerSide: 'SALES', profile: { salesTeamId: { in: heads } } },
      { ownerSide: 'OPERATION', order: { deliveredByTeamId: { in: heads } } },
      { ownerSide: 'OPERATION', order: { deliveredByTeamId: null }, project: { teamId: { in: heads } } },
      { ownerSide: 'OPERATION', orderId: null, project: { teamId: { in: heads } } },
      // ADR 0142 follow-up: a ticket about the work of a member of an extra team the caller leads (QC waiting and the like).
      { ownerSide: 'OPERATION', project: { extraTeams: { some: { teamId: { in: heads } } } }, order: { assignees: { some: { user: { memberships: { some: { unitId: { in: heads } } } } } } } },
    );
  }
  const rows = await prisma.ticket.findMany({ where: { status: 'OPEN', OR: or }, select: ticketSelect, orderBy: { openedAt: 'asc' } });
  const owners = await ownersOf(prisma, rows);
  const all = rows.map((t) => view(t, owners.get(t.id), new Date()));
  const headSet = new Set(heads);
  const mine = all.filter((t) => t.owner?.userIds.includes(actor.id));
  // The team behind each ticket as the owner rule places it (the Sales team, or the Operation team of the order or of its assignee).
  const team = rows.filter((t) => {
    const id = owners.get(t.id)?.teamId;
    return !!id && headSet.has(id);
  }).length;
  return { tickets: mine, counts: { mine: mine.length, team } };
};

// ───────────────────────── Resolve ─────────────────────────

/** Only the current owner may Resolve; checked on the server, again inside the transaction. */
export const resolve = async (actor: Actor, tree: OrgTree, ticketId: string) => {
  const t = await prisma.ticket.findUnique({ where: { id: ticketId }, select: ticketSelect });
  if (!t) throw new AppError(404, TICKET_NOT_FOUND);
  // Someone who may not see the project learns nothing about the ticket.
  await loadProject(workScope(actor, tree), t.projectId, { noTeam: true }).catch(keepNotHeld(TICKET_NOT_FOUND));
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  if (t.status !== 'OPEN') throw new AppError(409, TICKET_CLOSED_ALREADY);
  // A system ticket closes when its cause ends (QC pass or Send back for QC waiting), not by Resolve.
  if (SYSTEM_TYPES.has(t.type)) throw new AppError(403, SYSTEM_TICKET_RESOLVE);
  const now = new Date();
  const publish = await prisma.$transaction(async (tx) => {
    const owner = await ownerOf(tx, t);
    // T-325 / ADR 0068 §7: an escalation is closed by the Operation Manager it waits on, or the Super Admin.
    if (t.type === 'ESCALATION') {
      if (actor.systemRole !== 'SUPER_ADMIN' && (!owner.userId || owner.userId !== actor.id)) throw new AppError(403, ONLY_MANAGER);
    } else if (!owner.userIds.includes(actor.id)) {
      // ADR 0070 §4: the Lead of the order's team may also resolve a Client issue; ADR 0121: so may the Super Admin.
      // ADR 0142 follow-up: so may the Lead of the assignee's team (owner.teamId) when that is an extra team.
      const clientIssue = t.type === 'CLIENT_ISSUE';
      const leads = async () => (await canLeadTeam(actor, tree, opsTeamOf(t), now)) || (owner.teamId !== opsTeamOf(t) && (await canLeadTeam(actor, tree, owner.teamId, now)));
      if (!clientIssue || !(actor.systemRole === 'SUPER_ADMIN' || (await leads()))) throw new AppError(403, ONLY_OWNER);
    }
    const done = await closeTicket(tx, t, actor.id, t.ownerSide as Side, 'RESOLVE', now, null);
    if (!done) throw new AppError(409, TICKET_CLOSED_ALREADY);
    return done;
  });
  await publish();
  const fresh = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: ticketSelect });
  return (await views([fresh], now))[0];
};

// ───────────────────────── Reopen (ADR 0070 §4) ─────────────────────────

/**
 * Sales reopens a resolved Client issue within the reopen window (src/config/turn.ts), with a reason. The ticket opens
 * again with fresh timers counted from now; the thread's turn moves to Operation like any Sales post.
 */
export const reopen = async (actor: Actor, tree: OrgTree, ticketId: string, reason: string, now: Date = new Date()) => {
  const t = await prisma.ticket.findUnique({ where: { id: ticketId }, select: ticketSelect });
  if (!t) throw new AppError(404, TICKET_NOT_FOUND);
  const p = await loadProject(workScope(actor, tree), t.projectId, { noTeam: true }).catch(keepNotHeld(TICKET_NOT_FOUND));
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const scope = workScope(actor, tree);
  const side = actingSide(actor, scope, sidesOf(p));
  if (side !== 'SALES') throw new AppError(403, REOPEN_ONLY_SALES);
  if (t.type !== 'CLIENT_ISSUE' || t.status !== 'CLOSED' || !t.closedAt) throw new AppError(409, REOPEN_ONLY_ISSUE);
  if (now.getTime() - t.closedAt.getTime() > TURN_TIMERS.reopen.windowHours * 60 * MINUTE) throw new AppError(409, REOPEN_TOO_LATE);
  const text = reason.trim();
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.ticket.updateMany({
      where: { id: t.id, status: 'CLOSED' },
      data: { status: 'OPEN', closedAt: null, closedById: null, openedAt: now, dueAt: new Date(now.getTime() + TURN_TIMERS.clientIssue.reminderHours * 60 * MINUTE) },
    });
    if (count !== 1) throw new AppError(409, TICKET_CLOSED_ALREADY);
    await tx.ticketStep.deleteMany({ where: { ticketId: t.id } });
    const byName = await nameOf(tx, actor.id);
    await logTicketEvent(tx, {
      projectId: t.projectId,
      itemId: t.itemId,
      orderId: t.orderId,
      type: 'TICKET_OPENED',
      actorId: actor.id,
      side: 'SALES',
      meta: { ticketId: t.id, type: t.type, ownerSide: t.ownerSide, reopened: true, reason: text, by: byName, line: `Client issue reopened by ${byName}: ${text}` },
    }, now);
    await writeAudit(tx, { entity: 'TICKET', entityId: t.id, action: 'STATUS_CHANGE', actorId: actor.id, meta: { projectId: t.projectId, type: t.type, reopened: true, reason: text } });
    await moveTurn(tx, { projectId: t.projectId, side: 'SALES', itemId: t.itemId, kind: 'CLIENT_ISSUE', orderId: t.orderId, at: now });
    return queueTicketEvent(REALTIME_EVENT.TICKET_OPENED, t.id, t.projectId, [actor.id]);
  });
  await publish();
  const fresh = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: ticketSelect });
  return (await views([fresh], now))[0];
};
