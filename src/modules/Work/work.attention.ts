import type { Request } from 'express';
import { z } from 'zod';
import { USES_PROJECT_TEAM } from './work.orderTeam';
import type { Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { features } from '../../config/features';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { durationText, TICKET_NAME } from '../Ticket/ticket.constant';
import { readHours, TICKET_STEPS } from '../Ticket/ticket.hours';
import { dhakaDay, opsTeamOf, salesLeadsOf } from '../Ticket/ticket.owner';
import { openEscalationTicket, SYSTEM_TICKET_TYPES } from '../Ticket/ticket.service';
import { canLeadTeam } from './work.assign';
import { assigneesSelect, toRefs } from './work.assignees';
import { dueDateOf, isLateOrder } from './work.late';
import { currentHolderId } from './work.notify';
import { BOARD_STAGES, deskFilterOf, deskTeamsOf, type DeskFilter } from './work.stage';
import { moveTurn } from './work.turn';

// T-298 / ADR 0060 §6.2, v4 UI wording 3.8: the Ops Lead's Needs attention list, and its two actions. The list reads
// the orders on the board of the teams the caller leads, manages or stands in for today (the board's rule), with a
// reason on each: Late, Deadline today, No log for 48 h (an open No daily log ticket past its Lead step), Sales not
// answering (an open Sales-side ticket on the order past its reminder). It also lists the teams' open system tickets
// with their age. Escalate to Sales Lead tells the Sales Lead of the profile's team, loud; Ask Sales posts a question
// to the holder and that Sales Lead. Both are for the order's Lead, the backup today, a Head or Manager above, or
// Super Admin; never a member, another team's Lead, Sales or a Viewer. Reassign is the T-292 route.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const ATTENTION_NOT_ALLOWED = 'Only an Ops Lead can see this list.';
export const ORDER_NOT_FOUND = 'Order not found';
export const ACT_NOT_ALLOWED = "Only the Ops Lead of this order's team can do this.";
export const NO_SALES_LEAD = "This profile's Sales team has no Lead yet.";
export const SENT_TO_SALES_LEAD = 'Sent to the Sales Lead.';
export const ASKED = 'Sent to Sales.';
export const WRITE_QUESTION = 'Write what you need from Sales.';
export const ORDER_CLOSED = 'This order is closed.';
/** Escalate is rate limited: once per order in this many minutes. */
export const ESCALATE_EVERY_MINUTES = 30;
export const escalatedRecently = (minutes: number) => `Already sent to the Sales Lead. Try again in ${durationText(minutes)}.`;

export const REASON_LABEL = {
  LATE: 'Late',
  DEADLINE_TODAY: 'Deadline today',
  NO_LOG_48H: 'No log for 48 h',
  SALES_NOT_ANSWERING: 'Sales not answering',
  TICKET_UNANSWERED_12H: 'Ticket unanswered for 12 h',
  UNASSIGNED_3H: 'Unassigned for 3 h',
  QC_WAITING_8H: 'QC waiting for 8 h',
} as const;
export type Reason = keyof typeof REASON_LABEL;

// T-327 / ADR 0068 §8: the three waits a Lead and a Manager both count. One rule each, so the Needs attention list,
// the Lead's box and the Manager's team table agree.
export const UNASSIGNED_HOURS = 3;
export const QC_WAIT_HOURS = 8;
export const TICKET_UNANSWERED_HOURS = 12;
type Waiting = { opsStage: string; assignees: { userId: string }[]; createdAt: Date; updatedAt: Date; tickets: { type: string; ownerSide: string; openedAt: Date }[] };
const olderThan = (from: Date, hours: number, now: Date) => now.getTime() - from.getTime() > hours * HOUR;
/** On the board with nobody assigned for more than 3 hours (counted from the order's creation). */
export const unassignedTooLong = (o: Waiting, now: Date) => o.assignees.length === 0 && olderThan(o.createdAt, UNASSIGNED_HOURS, now);
/** In QC for more than 8 hours: counted from the open QC waiting ticket, else from the order's last change. */
export const qcTooLong = (o: Waiting, now: Date) =>
  o.opsStage === 'QC' && olderThan(o.tickets.find((t) => t.type === 'QC_WAITING')?.openedAt ?? o.updatedAt, QC_WAIT_HOURS, now);
/** An open Operation-side ticket a person opened (no system ticket, no escalation) nobody answered for more than 12 hours. */
export const ticketUnanswered = (o: Waiting, now: Date) =>
  o.tickets.some((t) => t.ownerSide === 'OPERATION' && !SYSTEM.has(t.type) && t.type !== 'ESCALATION' && olderThan(t.openedAt, TICKET_UNANSWERED_HOURS, now));

const QUESTION_MAX = 2000;
const FIRST_WORDS = 60;
const SYSTEM = new Set<string>(SYSTEM_TICKET_TYPES);

const label = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;
const age = (from: Date, now: Date) => Math.max(0, Math.round((now.getTime() - from.getTime()) / MINUTE));
/** "5 h", and from two days "4 d". */
const waitText = (minutes: number) => (minutes >= 48 * 60 ? `${Math.floor(minutes / (24 * 60))} d` : minutes >= 60 ? `${Math.floor(minutes / 60)} h` : durationText(minutes));
const teamWhere = (teams: string[]): Prisma.OrderWhereInput => ({ OR: [{ deliveredByTeamId: { in: teams } }, { ...USES_PROJECT_TEAM, project: { teamId: { in: teams } } }] });

// ───────────────────────── The list ─────────────────────────

export const needsAttention = async (actor: Actor, tree: OrgTree, filter?: DeskFilter, now: Date = new Date()) => {
  const { teams, sales } = await deskTeamsOf(actor, tree, filter, now);
  if (teams.length === 0) throw new AppError(403, ATTENTION_NOT_ALLOWED);
  const hours = await readHours();
  const h = (key: string) => hours.get(key)! * HOUR;
  const rows = await prisma.order.findMany({
    // ADR 0147: only orders of the Current KAM tab (or made in the portal).
    where: { opsStage: { in: [...BOARD_STAGES] }, AND: [sales, currentTabOrderWhere()], ...teamWhere(teams) },
    select: {
      id: true,
      projectId: true,
      orderNumber: true,
      orderKey: true,
      opsStage: true,
      deadlineAt: true,
      internalDeadlineAt: true,
      priority: true,
      lastLogAt: true,
      deliveredByTeamId: true,
  deliveredBy: true,
      assigneeId: true,
      createdAt: true,
      updatedAt: true,
      assignee: { select: { id: true, fullName: true } },
      assignees: assigneesSelect,
      project: { select: { teamId: true, name: true, clientUserId: true } },
      // T-337: Client update due rows are no reason and no row while FEATURE_CLIENT_UPDATES is off.
      tickets: {
        where: { status: 'OPEN', ...(features.clientUpdates ? {} : { type: { not: 'CLIENT_UPDATE_DUE' as const } }) },
        select: { id: true, type: true, ownerSide: true, openedAt: true, dueAt: true, steps: { select: { step: true } } },
        orderBy: { openedAt: 'asc' },
      },
    },
  });
  const today = dhakaDay(now).getTime();
  const orders = [];
  const systemTickets = [];
  for (const r of rows) {
    const reasons: Reason[] = [];
    // Late is the one rule of ADR 0068 §2 (work.late.ts): the internal deadline, else the sheet deadline.
    const due = dueDateOf(r);
    if (isLateOrder(r, now)) reasons.push('LATE');
    else if (due && dhakaDay(due).getTime() === today) reasons.push('DEADLINE_TODAY');
    const [logReminder, logLead] = TICKET_STEPS.NO_DAILY_LOG;
    if (r.tickets.some((t) => t.type === 'NO_DAILY_LOG' && now.getTime() >= t.openedAt.getTime() - h(logReminder.key) + h(logLead.key))) reasons.push('NO_LOG_48H');
    const salesLate = r.tickets.some((t) => {
      if (t.ownerSide !== 'SALES') return false;
      const first = TICKET_STEPS[t.type]?.[0];
      if (!first || first.step !== 'REMINDER') return false;
      return t.steps.some((x) => x.step === 'REMINDER') || now.getTime() >= t.openedAt.getTime() + h(first.key);
    });
    if (salesLate) reasons.push('SALES_NOT_ANSWERING');
    if (ticketUnanswered(r, now)) reasons.push('TICKET_UNANSWERED_12H');
    if (unassignedTooLong(r, now)) reasons.push('UNASSIGNED_3H');
    if (qcTooLong(r, now)) reasons.push('QC_WAITING_8H');
    const tickets = r.tickets.map((t) => ({ id: t.id, type: t.type, name: TICKET_NAME[t.type], ownerSide: t.ownerSide, system: SYSTEM.has(t.type), openedAt: t.openedAt, ageMinutes: age(t.openedAt, now), ageText: durationText(age(t.openedAt, now)) }));
    const base = {
      orderId: r.id,
      projectId: r.projectId,
      orderNumber: label(r),
      client: r.project.clientUserId,
      projectName: r.project.name,
      teamId: opsTeamOf({ order: r, project: r.project }),
      stage: r.opsStage,
      assignee: r.assignee ? { id: r.assignee.id, name: r.assignee.fullName } : null,
      assignees: toRefs(r.assignees),
      priority: r.priority,
      deadlineAt: r.deadlineAt,
      internalDeadlineAt: r.internalDeadlineAt,
      lastLogAt: r.lastLogAt,
      // ADR 0098: how long nobody has been assigned, and how long QC has waited, for the Super Admin's desk.
      unassignedText: r.assignees.length === 0 ? waitText(age(r.createdAt, now)) : null,
      qcWaitText: r.opsStage === 'QC' ? waitText(age(r.tickets.find((t) => t.type === 'QC_WAITING')?.openedAt ?? r.updatedAt, now)) : null,
    };
    for (const t of tickets) if (t.system) systemTickets.push({ ...t, orderId: r.id, projectId: r.projectId, orderNumber: base.orderNumber, client: base.client });
    if (reasons.length) orders.push({ ...base, reasons: reasons.map((code) => ({ code, label: REASON_LABEL[code] })), tickets });
  }
  // Late first (most late first), then the nearest deadline.
  orders.sort((a, b) => (dueDateOf(a)?.getTime() ?? Infinity) - (dueDateOf(b)?.getTime() ?? Infinity));
  systemTickets.sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  return { teams, orders, systemTickets };
};

// ───────────────────────── Escalate to Sales Lead, Ask Sales ─────────────────────────

const actSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  project: { select: { id: true, teamId: true, name: true, clientUserId: true, profileId: true, profile: { select: { salesTeamId: true } } } },
} as const;
type ActRow = Prisma.OrderGetPayload<{ select: typeof actSelect }>;

/** The order, checked against the caller: the Lead of its team, the backup today, a Head or Manager above, Super Admin. */
const loadForLead = async (actor: Actor, tree: OrgTree, orderId: string, now: Date): Promise<ActRow> => {
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: actSelect });
  if (!o) throw new AppError(404, ORDER_NOT_FOUND);
  if (!isWriter(actor) || !(await canLeadTeam(actor, tree, opsTeamOf({ order: o, project: o.project }), now))) throw new AppError(403, ACT_NOT_ALLOWED);
  if (o.opsStage === 'DONE') throw new AppError(409, ORDER_CLOSED);
  return o;
};

const nameOf = async (tx: Prisma.TransactionClient, id: string) => (await tx.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'Someone';

/** ADR 0099: every Lead of the profile's Sales team. */
const salesLeadsOfOrder = async (db: Prisma.TransactionClient, o: ActRow) => {
  const team = o.project.profile?.salesTeamId ?? null;
  return team ? ((await salesLeadsOf(db, [team])).get(team) ?? []) : [];
};

export const escalateToSalesLead = async (actor: Actor, tree: OrgTree, orderId: string, now: Date = new Date()) => {
  await loadForLead(actor, tree, orderId, now);
  const out = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: actSelect });
    // One per order in the window, whoever pressed it; the order row lock keeps two presses from both passing.
    await tx.$executeRaw`SELECT 1 FROM "orders" WHERE "id" = ${orderId}::uuid FOR UPDATE`;
    const last = await tx.workEvent.findFirst({
      where: { orderId, type: 'TICKET_ESCALATED', createdAt: { gt: new Date(now.getTime() - ESCALATE_EVERY_MINUTES * MINUTE) }, meta: { path: ['manual'], equals: true } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (last) throw new AppError(429, escalatedRecently(Math.max(1, ESCALATE_EVERY_MINUTES - age(last.createdAt, now))));
    const leads = await salesLeadsOfOrder(tx, o);
    if (leads.length === 0) throw new AppError(409, NO_SALES_LEAD);
    const byName = await nameOf(tx, actor.id);
    const client = o.project.clientUserId;
    const line = `Escalated to ${leads.map((l) => l.fullName).join(', ')} by ${byName}`;
    const leadIds = leads.map((l) => l.id);
    await tx.workEvent.create({
      data: { projectId: o.projectId, orderId, type: 'TICKET_ESCALATED', actorId: actor.id, meta: { side: 'OPERATION', orderId, orderNumber: label(o), manual: true, toRole: 'SALES_LEAD', toUserIds: leadIds, byName, line }, createdAt: now },
    });
    await tx.project.update({ where: { id: o.projectId }, data: { workActivityAt: now } });
    await writeAudit(tx, { entity: 'ORDER', entityId: orderId, action: 'ESCALATE', actorId: actor.id, meta: { projectId: o.projectId, orderNumber: label(o), toRole: 'SALES_LEAD', toUserIds: leadIds } });
    const text = `${byName} needs an answer on ${client}`;
    const title = `Escalated · ${client}`;
    const sent = await notify(
      tx,
      leadIds,
      NOTIFICATION_TYPE.TICKET_ESCALATED,
      { projectId: o.projectId, orderId, orderNumber: label(o), text, title, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, manual: true, time: now.toISOString() },
      { push: { userIds: leadIds, notice: { title, body: text, tag: `escalate-${orderId}`, url: `/my-work?project=${o.projectId}`, type: NOTIFICATION_TYPE.TICKET_ESCALATED } }, eventType: 'sla.alert' },
    );
    return { sent, leadId: leadIds[0] };
  });
  try {
    await out.sent.publish();
  } catch (err) {
    console.error('Sending the escalation notice failed', orderId, (err as Error).message);
  }
  return { orderId, salesLeadId: out.leadId, message: SENT_TO_SALES_LEAD };
};

export const askSalesBodySchema = z.object({ text: z.string().max(QUESTION_MAX * 2) }).strict();

export const askSalesAboutOrder = async (actor: Actor, tree: OrgTree, orderId: string, body: z.infer<typeof askSalesBodySchema>, now: Date = new Date()) => {
  const text = stripTags(body.text ?? '').trim().slice(0, QUESTION_MAX);
  if (text.length < 3) throw new AppError(422, WRITE_QUESTION);
  await loadForLead(actor, tree, orderId, now);
  const out = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: actSelect });
    const byName = await nameOf(tx, actor.id);
    // A message from Ops on the order's thread: the holder and the Sales Lead answer it as any other.
    const item = await tx.workItem.create({
      data: { projectId: o.projectId, orderId, kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: text, status: 'NEW', createdById: actor.id, createdAt: now },
      select: { id: true },
    });
    await tx.workEvent.create({ data: { projectId: o.projectId, itemId: item.id, orderId, type: 'POSTED', actorId: actor.id, meta: { side: 'OPERATION', askSales: true }, createdAt: now } });
    await tx.project.update({ where: { id: o.projectId }, data: { workActivityAt: now } });
    // T-333 / ADR 0070 §2: a Lead posting as Operation moves the turn to Sales.
    const moved = await moveTurn(tx, { projectId: o.projectId, side: 'OPERATION', itemId: item.id, kind: 'WORK_UPDATE', orderId, actorId: actor.id, at: now });
    await writeAudit(tx, { entity: 'ORDER', entityId: orderId, action: 'CREATE', actorId: actor.id, meta: { projectId: o.projectId, itemId: item.id, orderNumber: label(o), via: 'ASK_SALES' } });
    const [holder, leads] = await Promise.all([currentHolderId(tx, { ...o.project, orderNumber: null }), salesLeadsOfOrder(tx, o)]);
    const to = [...new Set([holder, ...leads.map((l) => l.id)].filter((x): x is string => !!x && x !== actor.id))];
    const client = o.project.clientUserId;
    const words = text.length > FIRST_WORDS ? `${text.slice(0, FIRST_WORDS).trimEnd()}…` : text;
    const line = `${byName} asks about order #${label(o)} on ${client}: ${words}`;
    const title = `${client} · Question from Ops`;
    const sent = await notify(
      tx,
      to,
      NOTIFICATION_TYPE.WORK_ITEM_NEW,
      { projectId: o.projectId, itemId: item.id, orderId, orderNumber: label(o), kind: 'WORK_UPDATE', fromSide: 'OPERATION', text: line, title, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString(), popup: true },
      { push: { userIds: to, notice: { title, body: line, tag: `ask-${orderId}`, url: `/my-work?project=${o.projectId}`, type: NOTIFICATION_TYPE.WORK_ITEM_NEW } } },
    );
    return { sent, itemId: item.id, to, moved };
  });
  for (const a of out.moved) await a.publish();
  try {
    await out.sent.publish();
  } catch (err) {
    console.error('Sending the Ask Sales notice failed', orderId, (err as Error).message);
  }
  return { orderId, itemId: out.itemId, sentTo: out.to, message: ASKED };
};

// ───────────────────────── Escalate to the Operation Manager (T-325) ─────────────────────────

export const ESCALATED_TO_MANAGER = 'Escalated to the Operation Manager.';
export const escalateBodySchema = z.object({ note: z.string().max(QUESTION_MAX * 2).optional() }).strict();

/**
 * T-325 / ADR 0068 §7: the order's Lead (the backup today, a Head or Manager above, Super Admin) opens an Escalation
 * ticket. It waits on the Head of the service line above the team; only that Manager or the Super Admin closes it.
 */
export const escalateToManager = async (actor: Actor, tree: OrgTree, orderId: string, body: z.infer<typeof escalateBodySchema>, now: Date = new Date()) => {
  await loadForLead(actor, tree, orderId, now);
  const note = stripTags(body.note ?? '').trim().slice(0, QUESTION_MAX) || null;
  const out = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: actSelect });
    return openEscalationTicket(tx, { projectId: o.projectId, orderId, actorId: actor.id, at: now, note });
  });
  await out.publish();
  return { orderId, ticketId: out.ticketId, managerId: out.owner.userId, message: ESCALATED_TO_MANAGER };
};

// ───────────────────────── Route handlers ─────────────────────────

const idSchema = z.string().uuid();
const orderIdOf = (raw: unknown): string => {
  const id = idSchema.safeParse(raw);
  if (!id.success) throw new AppError(404, ORDER_NOT_FOUND);
  return id.data;
};
const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** GET /work/needs-attention?teamId= */
export const needsAttentionHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await needsAttention(actor, tree, deskFilterOf(req.query, ATTENTION_NOT_ALLOWED));
  sendResponse(res, { statusCode: 200, success: true, message: 'Needs attention', data });
});

/** POST /work/orders/:id/escalate-sales */
export const escalateSalesHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await escalateToSalesLead(actor, tree, orderIdOf(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});

/** POST /work/orders/:id/escalate { note? } */
export const escalateManagerHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const orderId = orderIdOf(req.params.id);
  const data = await escalateToManager(actor, tree, orderId, escalateBodySchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 201, success: true, message: data.message, data });
});

/** POST /work/orders/:id/ask-sales { text } */
export const askSalesOrderHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const orderId = orderIdOf(req.params.id);
  const data = await askSalesAboutOrder(actor, tree, orderId, askSalesBodySchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 201, success: true, message: data.message, data });
});
