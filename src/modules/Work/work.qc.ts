import type { Request } from 'express';
import { z } from 'zod';
import type { OpsStage, Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { opsLeadsOf, opsTeamOf } from '../Ticket/ticket.owner';
import { closeOrderTickets, openOrderTicket } from '../Ticket/ticket.service';
import { canLeadTeam } from './work.assign';
import { afterCommit, boardTeamsOf, setOpsStage, STAGE_LABEL } from './work.stage';

// T-296 / ADR 0060 §6: Submit for QC, QC pass, Send back. The assignee submits (stage QC, a QC_WAITING ticket for the
// Ops Lead, or the backup standing in today). The Lead of the order's team, a Head or Manager above it (the Operation
// Manager), Super Admin or the away backup passes it with all three checklist items ticked (stage Delivery requested,
// a REQUEST_DELIVERY ticket for the profile holder) or sends it back with notes (stage In progress). The assignee can
// never pass their own order, so a member never asks Sales to deliver. Delivered still comes only from KAM.

type Tx = Prisma.TransactionClient;

export const ORDER_NOT_FOUND = 'Order not found';
export const VIEW_ONLY = 'You have view-only access.';
export const ONLY_ASSIGNEE = 'Only the person assigned to this order can submit it for QC.';
export const ALREADY_IN_QC = 'This order is already in QC.';
export const ORDER_CLOSED = 'This order is closed.';
export const QC_NOT_ALLOWED = "Only the Ops Lead of this order's team can check QC.";
export const OWN_ORDER = 'You cannot pass QC on your own order. Ask your Lead.';
export const CHANGED = 'This order changed. Reload and check it again.';
export const TICK_ALL = 'Tick every item, or send it back.';
export const WRITE_NOTES = 'Write what needs fixing.';
export const PASSED = 'Passed. Sales has been asked to deliver.';
export const SUBMITTED = 'Sent to your Lead for QC.';
export const QC_LIST_NOT_ALLOWED = 'Only an Ops Lead can see the QC list.';
export const cannotSubmitFrom = (s: OpsStage) => `This order is in ${STAGE_LABEL[s]} and cannot go to QC now.`;
export const sentBackTo = (name: string) => `Sent back to ${name}.`;

const NOTES_MAX = 2000;
const FIRST_WORDS = 60;
/** v4 UI wording 3.9: the three items, all required. */
export const CHECKLIST = ['matchesInstructionSheet', 'meetingActionItemsDone', 'filesAttached'] as const;
export const CHECKLIST_LABEL: Record<(typeof CHECKLIST)[number], string> = {
  matchesInstructionSheet: 'Matches instruction sheet',
  meetingActionItemsDone: 'Meeting action items done',
  filesAttached: 'Files attached',
};

const SUBMIT_FROM: readonly OpsStage[] = ['TODO', 'IN_PROGRESS'];

const orderSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  assigneeId: true,
  deliveredByTeamId: true,
  assignee: { select: { fullName: true } },
  project: { select: { teamId: true, name: true, clientUserId: true } },
} as const;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const label = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;
const teamOf = (o: OrderRow) => opsTeamOf({ order: o, project: o.project });
const urlOf = (projectId: string) => `/my-work?project=${projectId}`;

const loadOrder = async (db: Tx | typeof prisma, id: string): Promise<OrderRow> => {
  const o = await db.order.findUnique({ where: { id }, select: orderSelect });
  if (!o) throw new AppError(404, ORDER_NOT_FOUND);
  return o;
};
const nameOf = async (tx: Tx, id: string) => (await tx.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'Someone';

/** The QC_PASSED / QC_SENT_BACK log line (v4 UI wording 3.3). */
const logQc = (tx: Tx, o: OrderRow, type: 'QC_PASSED' | 'QC_SENT_BACK', actorId: string, meta: Record<string, unknown>, at: Date) =>
  Promise.all([
    tx.workEvent.create({
      data: { projectId: o.projectId, orderId: o.id, type, actorId, meta: { side: 'OPERATION', orderId: o.id, orderNumber: label(o), ...meta } as Prisma.InputJsonValue, createdAt: at },
    }),
    tx.project.update({ where: { id: o.projectId }, data: { workActivityAt: at } }),
  ]);

const sendAll = async (list: { publish: () => Promise<void> }[], what: string, id: string) => {
  for (const s of list) {
    try {
      await s.publish();
    } catch (err) {
      console.error(`Sending the ${what} notice failed`, id, (err as Error).message);
    }
  }
};

// ───────────────────────── Submit for QC ─────────────────────────

/** The order's assignee only (not a helper, not the Lead for them). Stage QC and a QC_WAITING ticket for the Lead. */
export const submitForQc = async (actor: Actor, orderId: string, now: Date = new Date()) => {
  if (!isWriter(actor)) throw new AppError(403, VIEW_ONLY);
  const before = await loadOrder(prisma, orderId);
  if (before.assigneeId !== actor.id) throw new AppError(403, ONLY_ASSIGNEE);
  const later = afterCommit();
  const notices: { publish: () => Promise<void> }[] = [];
  await prisma.$transaction(async (tx) => {
    const o = await loadOrder(tx, orderId);
    if (o.assigneeId !== actor.id) throw new AppError(403, ONLY_ASSIGNEE);
    if (o.opsStage === 'QC') throw new AppError(409, ALREADY_IN_QC);
    if (o.opsStage === 'DONE') throw new AppError(409, ORDER_CLOSED);
    if (!SUBMIT_FROM.includes(o.opsStage)) throw new AppError(409, cannotSubmitFrom(o.opsStage));
    const byName = await nameOf(tx, actor.id);
    const changed = later.add(await setOpsStage(tx, { orderId, to: 'QC', actorId: actor.id, byName, at: now, onlyFrom: [o.opsStage], line: `Submitted for QC by ${byName}` }));
    if (!changed) throw new AppError(409, CHANGED);
    const teamId = teamOf(o);
    // QC waiting is always the Ops Lead's, or the backup's while the Lead is away (opsLeadsOf, T-297).
    const lead = teamId ? ((await opsLeadsOf(tx, [teamId], now)).get(teamId) ?? null) : null;
    const ticket = later.add(await openOrderTicket(tx, { projectId: o.projectId, orderId, type: 'QC_WAITING', actorId: actor.id, at: now, ownerName: lead?.fullName ?? 'Ops Lead', extra: [lead?.id ?? null] }));
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'STAGE_CHANGE',
      actorId: actor.id,
      changes: { opsStage: [changed.from, 'QC'] },
      meta: { projectId: o.projectId, orderNumber: label(o), via: 'SUBMIT_QC', ticketId: ticket.ticketId },
    });
    // v4 UI wording, Notifications: "QC waiting" to the Ops Lead (or backup).
    if (lead && lead.id !== actor.id) {
      const client = o.project.clientUserId;
      const text = `${byName} submitted ${client} #${label(o)} for QC`;
      notices.push(
        await notify(
          tx,
          [lead.id],
          NOTIFICATION_TYPE.QC_WAITING,
          { projectId: o.projectId, orderId, orderNumber: label(o), ticketId: ticket.ticketId, text, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString(), popup: true },
          { push: { userIds: [lead.id], notice: { title: 'QC waiting', body: text, tag: `qc-${orderId}`, url: urlOf(o.projectId), type: NOTIFICATION_TYPE.QC_WAITING } } },
        ),
      );
    }
  });
  await later.send();
  await sendAll(notices, 'QC waiting', orderId);
  return { orderId, stage: 'QC' as const, message: SUBMITTED };
};

// ───────────────────────── QC pass and Send back ─────────────────────────

/** The Lead of the order's team, a Head or Manager above it, Super Admin, or the backup standing in today. Never the assignee. */
const requireChecker = async (actor: Actor, tree: OrgTree, o: OrderRow, now: Date) => {
  if (!isWriter(actor)) throw new AppError(403, VIEW_ONLY);
  if (!(await canLeadTeam(actor, tree, teamOf(o), now))) throw new AppError(403, QC_NOT_ALLOWED);
  if (o.assigneeId === actor.id) throw new AppError(403, OWN_ORDER);
};

export const qcPassBodySchema = z
  .object({ checklist: z.object({ matchesInstructionSheet: z.boolean().optional(), meetingActionItemsDone: z.boolean().optional(), filesAttached: z.boolean().optional() }).strict().optional() })
  .strict();
export type QcPassBody = z.infer<typeof qcPassBodySchema>;

export const qcPass = async (actor: Actor, tree: OrgTree, orderId: string, body: QcPassBody, now: Date = new Date()) => {
  const before = await loadOrder(prisma, orderId);
  await requireChecker(actor, tree, before, now);
  const checklist = Object.fromEntries(CHECKLIST.map((k) => [k, body.checklist?.[k] === true])) as Record<(typeof CHECKLIST)[number], boolean>;
  if (!CHECKLIST.every((k) => checklist[k])) throw new AppError(422, TICK_ALL);

  const later = afterCommit();
  const notices: { publish: () => Promise<void> }[] = [];
  const out = await prisma.$transaction(async (tx) => {
    const o = await loadOrder(tx, orderId);
    await requireChecker(actor, tree, o, now);
    if (o.opsStage !== 'QC') throw new AppError(409, CHANGED);
    const byName = await nameOf(tx, actor.id);
    const changed = later.add(await setOpsStage(tx, { orderId, to: 'DELIVERY_REQUESTED', actorId: actor.id, byName, at: now, onlyFrom: ['QC'] }));
    if (!changed) throw new AppError(409, CHANGED);
    await logQc(tx, o, 'QC_PASSED', actor.id, { checklist, byName, line: `QC passed by ${byName}` }, now);
    for (const p of await closeOrderTickets(tx, orderId, ['QC_WAITING'], actor.id, now)) later.add({ publish: p });
    // T-298 / v4 UI wording 3.1: the "Request delivery" bubble on the Ops side, and the ticket carries it. Its state is
    // the ticket's, so the item keeps no status (it never counts as an open request).
    const bubble = await tx.workItem.create({
      data: { projectId: o.projectId, orderId, kind: 'REQUEST_DELIVERY', fromSide: 'OPERATION', body: `${o.project.clientUserId} #${label(o)} passed QC. Deliver it to the client.`, status: 'NEW', createdById: actor.id, createdAt: now },
      select: { id: true },
    });
    await tx.workEvent.create({ data: { projectId: o.projectId, itemId: bubble.id, orderId, type: 'POSTED', actorId: actor.id, meta: { side: 'OPERATION' }, createdAt: now } });
    // The Request delivery ticket, for the profile holder (the Sales Lead when nobody holds it).
    const ticket = later.add(await openOrderTicket(tx, { projectId: o.projectId, orderId, type: 'REQUEST_DELIVERY', actorId: actor.id, at: now, itemId: bubble.id }));
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'QC_PASS',
      actorId: actor.id,
      changes: { opsStage: ['QC', 'DELIVERY_REQUESTED'] },
      meta: { projectId: o.projectId, orderNumber: label(o), checklist, ticketId: ticket.ticketId },
    });
    // v4 UI wording, Notifications: "Request delivery" to the holder; push title "Ready to deliver".
    const to = ticket.owner.userId;
    if (ticket.created && to && to !== actor.id) {
      const client = o.project.clientUserId;
      const text = `${client} #${label(o)} passed QC. Deliver it to the client.`;
      notices.push(
        await notify(
          tx,
          [to],
          NOTIFICATION_TYPE.REQUEST_DELIVERY,
          { projectId: o.projectId, orderId, orderNumber: label(o), ticketId: ticket.ticketId, itemId: bubble.id, text, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString(), popup: true },
          { push: { userIds: [to], notice: { title: 'Ready to deliver', body: text, tag: `deliver-${orderId}`, url: urlOf(o.projectId), type: NOTIFICATION_TYPE.REQUEST_DELIVERY } } },
        ),
      );
    }
    return { ticketId: ticket.ticketId, ownerId: to, itemId: bubble.id };
  });
  await later.send();
  await sendAll(notices, 'Request delivery', orderId);
  return { orderId, stage: 'DELIVERY_REQUESTED' as const, ticketId: out.ticketId, ownerId: out.ownerId, itemId: out.itemId, checklist, message: PASSED };
};

export const sendBackBodySchema = z.object({ notes: z.string().max(NOTES_MAX * 2).optional() }).strict();
export type SendBackBody = z.infer<typeof sendBackBodySchema>;

export const sendBack = async (actor: Actor, tree: OrgTree, orderId: string, body: SendBackBody, now: Date = new Date()) => {
  const before = await loadOrder(prisma, orderId);
  await requireChecker(actor, tree, before, now);
  const notes = stripTags(body.notes ?? '').trim().slice(0, NOTES_MAX);
  if (!notes) throw new AppError(422, WRITE_NOTES);

  const later = afterCommit();
  const notices: { publish: () => Promise<void> }[] = [];
  const out = await prisma.$transaction(async (tx) => {
    const o = await loadOrder(tx, orderId);
    await requireChecker(actor, tree, o, now);
    if (o.opsStage !== 'QC') throw new AppError(409, CHANGED);
    const byName = await nameOf(tx, actor.id);
    const changed = later.add(await setOpsStage(tx, { orderId, to: 'IN_PROGRESS', actorId: actor.id, byName, at: now, onlyFrom: ['QC'] }));
    if (!changed) throw new AppError(409, CHANGED);
    // The notes are the message to the assignee: a thread line on the order, and the "Sent back" notice.
    await logQc(tx, o, 'QC_SENT_BACK', actor.id, { notes, byName, toUserId: o.assigneeId, toName: o.assignee?.fullName ?? null, line: `Sent back by ${byName}` }, now);
    for (const p of await closeOrderTickets(tx, orderId, ['QC_WAITING'], actor.id, now)) later.add({ publish: p });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'QC_SEND_BACK',
      actorId: actor.id,
      changes: { opsStage: ['QC', 'IN_PROGRESS'] },
      meta: { projectId: o.projectId, orderNumber: label(o), notes },
    });
    if (o.assigneeId && o.assigneeId !== actor.id) {
      const client = o.project.clientUserId;
      const words = notes.length > FIRST_WORDS ? `${notes.slice(0, FIRST_WORDS).trimEnd()}…` : notes;
      const text = `${byName} sent ${client} back: ${words}`;
      notices.push(
        await notify(
          tx,
          [o.assigneeId],
          NOTIFICATION_TYPE.QC_SENT_BACK,
          { projectId: o.projectId, orderId, orderNumber: label(o), notes, text, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString(), popup: true },
          { push: { userIds: [o.assigneeId], notice: { title: `Sent back · ${client}`, body: text, tag: `qc-${orderId}`, url: urlOf(o.projectId), type: NOTIFICATION_TYPE.QC_SENT_BACK } } },
        ),
      );
    }
    return { assigneeName: o.assignee?.fullName ?? null };
  });
  await later.send();
  await sendAll(notices, 'Sent back', orderId);
  return { orderId, stage: 'IN_PROGRESS' as const, notes, message: out.assigneeName ? sentBackTo(out.assigneeName) : 'Sent back.' };
};

// ───────────────────────── QC list ─────────────────────────

/** Orders in QC for the teams the caller leads, manages or stands in for today; oldest submit first. */
export const qcList = async (actor: Actor, tree: OrgTree, teamId?: string, now: Date = new Date()) => {
  let teams = await boardTeamsOf(actor, tree, now);
  if (teamId) teams = teams.filter((t) => t === teamId);
  if (teams.length === 0) throw new AppError(403, QC_LIST_NOT_ALLOWED);
  const rows = await prisma.order.findMany({
    where: { opsStage: 'QC', OR: [{ deliveredByTeamId: { in: teams } }, { deliveredByTeamId: null, project: { teamId: { in: teams } } }] },
    select: {
      ...orderSelect,
      deadlineAt: true,
      internalDeadlineAt: true,
      priority: true,
      tickets: { where: { type: 'QC_WAITING', status: 'OPEN' }, select: { id: true, openedAt: true }, take: 1 },
    },
  });
  const orders = rows
    .map((r) => ({
      orderId: r.id,
      projectId: r.projectId,
      orderNumber: label(r),
      client: r.project.clientUserId,
      projectName: r.project.name,
      teamId: teamOf(r),
      assignee: r.assigneeId ? { id: r.assigneeId, name: r.assignee?.fullName ?? null } : null,
      priority: r.priority,
      deadlineAt: r.deadlineAt,
      internalDeadlineAt: r.internalDeadlineAt,
      ticketId: r.tickets[0]?.id ?? null,
      submittedAt: r.tickets[0]?.openedAt ?? null,
    }))
    .sort((a, b) => (a.submittedAt?.getTime() ?? Infinity) - (b.submittedAt?.getTime() ?? Infinity));
  return { teams, checklist: CHECKLIST.map((key) => ({ key, label: CHECKLIST_LABEL[key] })), orders };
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

/** POST /work/orders/:id/submit-qc */
export const submitQcHandler = catchAsync(async (req: Request, res) => {
  const { actor } = caller(req);
  const data = await submitForQc(actor, orderIdOf(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});

/** POST /work/orders/:id/qc-pass { checklist } */
export const qcPassHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const orderId = orderIdOf(req.params.id);
  const data = await qcPass(actor, tree, orderId, qcPassBodySchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});

/** POST /work/orders/:id/send-back { notes } */
export const sendBackHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const orderId = orderIdOf(req.params.id);
  const data = await sendBack(actor, tree, orderId, sendBackBodySchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});

/** GET /work/qc?teamId= */
export const qcListHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const team = typeof req.query.teamId === 'string' ? idSchema.safeParse(req.query.teamId) : null;
  if (team && !team.success) throw new AppError(403, QC_LIST_NOT_ALLOWED);
  const data = await qcList(actor, tree, team?.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'QC', data });
});
