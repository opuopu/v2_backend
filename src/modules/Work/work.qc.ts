import type { Request } from 'express';
import { z } from 'zod';
import { USES_PROJECT_TEAM } from './work.orderTeam';
import type { OpsStage, Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { assigneeTeamOf, assigneeTeamsOf, memberIdsOf, opsLeadsOf, opsTeamOf } from '../Ticket/ticket.owner';
import { assigneesSelect, toRefs } from './work.assignees';
import { closeOrderTickets, closeTicketsOnReply, openOrderTicket } from '../Ticket/ticket.service';
import { canLeadTeam } from './work.assign';
import { afterCommit, canMoveStage, deskFilterOf, deskTeamsOf, type DeskFilter, setOpsStage, STAGE_LABEL } from './work.stage';
import { moveTurn } from './work.turn';
import { noticeProjectSelect, projectNotice, announceWorkChange } from './work.notify';
import { postToGroup } from './work.group';

// T-296 / ADR 0060 §6: Submit for QC, QC pass, Send back. The assignee submits (stage QC, a QC_WAITING ticket for the
// Ops Lead, or the backup standing in today). The Lead of the order's team, a Head or Manager above it (the Operation
// Manager), Super Admin or the away backup passes it with all four checks ticked (ADR 0102) (stage Delivery requested,
// a REQUEST_DELIVERY ticket for the profile holder) or sends it back with notes (stage QC failed, T-325). The assignee can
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
export const PASSED_DRAFT = 'Passed. Sales can see the draft now.';
export const SUBMITTED = 'Sent to your Lead for QC.';
export const QC_LIST_NOT_ALLOWED = 'Only an Ops Lead can see the QC list.';
export const cannotSubmitFrom = (s: OpsStage) => `This order is in ${STAGE_LABEL[s]} and cannot go to QC now.`;
export const sentBackTo = (name: string) => `Sent back to ${name}.`;

const NOTES_MAX = 2000;
const FIRST_WORDS = 60;
const CHECKED_SHOWN = 100;
/** ADR 0102 §4: the four checks, all required (they replace the three of v4). */
export const CHECKLIST = ['matchesRequest', 'linksWork', 'checkedDevices', 'messageClear'] as const;
export const CHECKLIST_LABEL: Record<(typeof CHECKLIST)[number], string> = {
  matchesRequest: 'Matches what the client asked for',
  linksWork: 'Links and files open and work',
  checkedDevices: 'Checked on mobile and desktop',
  messageClear: 'Message is clear and easy to understand',
};

/** T-325: QC failed and Revision go back to QC through a new Submit for QC. */
export const SUBMIT_FROM: readonly OpsStage[] = ['TODO', 'IN_PROGRESS', 'QC_FAILED', 'REVISION'];

const orderSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  assigneeId: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  assignee: { select: { fullName: true } },
  assignees: assigneesSelect,
  project: { select: { teamId: true, name: true, clientUserId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const label = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;
const teamOf = (o: OrderRow) => opsTeamOf({ order: o, project: o.project });
const assigneeInput = (o: OrderRow) => ({ base: teamOf(o), mainTeamId: o.project.teamId, extraTeamIds: o.project.extraTeams.map((e) => e.teamId), assigneeId: o.assigneeId, assigneeIds: memberIdsOf(o) });
/** ADR 0155: whether the person is one of the order's members. */
const isMember = (o: OrderRow, userId: string) => o.assignees.some((a) => a.userId === userId);
/** ADR 0142 follow-up: the assignee's team among the project's teams (main or extra); the order's team otherwise. */
const qcTeamOf = (db: Tx | typeof prisma, o: OrderRow) => assigneeTeamOf(db, assigneeInput(o));
const urlOf = (projectId: string) => `/my-work?project=${projectId}`;

const loadOrder = async (db: Tx | typeof prisma, id: string): Promise<OrderRow> => {
  const o = await db.order.findUnique({ where: { id }, select: orderSelect });
  if (!o) throw new AppError(404, ORDER_NOT_FOUND);
  return o;
};
const nameOf = async (tx: Tx, id: string) => (await tx.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'Someone';

/** The QC_PASSED / QC_SENT_BACK log line (v4 UI wording 3.3). */
const logQc = (tx: Tx, o: OrderRow, type: 'QC_PASSED' | 'QC_SENT_BACK', actorId: string, meta: Record<string, unknown>, at: Date, itemId?: string) =>
  Promise.all([
    tx.workEvent.create({
      // T-338: on a held message the line sits on that item (QC passed shows with it; a send-back stays hidden with it).
      data: { projectId: o.projectId, orderId: o.id, itemId: itemId ?? null, type, actorId, meta: { side: 'OPERATION', orderId: o.id, orderNumber: label(o), ...meta } as Prisma.InputJsonValue, createdAt: at },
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

type Later = ReturnType<typeof afterCommit>;
type Notice = { publish: () => Promise<void> };

/** T-338 / ADR 0072: the stages a held Draft or Delivery may put an order in QC from (any stage with a QC move). */
export const canEnterQc = (s: OpsStage) => s !== 'QC' && s !== 'DONE' && canMoveStage(s, 'QC');

/**
 * Moves the order to QC with the grey line "Submitted for QC by <name>" (no item, so Sales sees the line and never
 * the message), opens the Lead's QC_WAITING ticket and queues the "QC waiting" notice. Runs in the caller's
 * transaction; the order must be in a stage `canEnterQc` allows. Shared by Submit for QC and a held post (T-338).
 */
export const enterQc = async (tx: Tx, o: OrderRow, actorId: string, now: Date, later: Later, notices: Notice[], via: 'SUBMIT_QC' | 'HELD_POST') => {
  const orderId = o.id;
  const byName = await nameOf(tx, actorId);
  const changed = later.add(await setOpsStage(tx, { orderId, to: 'QC', actorId, byName, at: now, onlyFrom: [o.opsStage], line: `Submitted for QC by ${byName}` }));
  if (!changed) throw new AppError(409, CHANGED);
  // QC waiting is always the Ops Lead's, or the backup's while the Lead is away (opsLeadsOf, T-297). ADR 0142 follow-up:
  // the Lead of the assignee's team, which may be an extra team of the project.
  const teamId = await qcTeamOf(tx, o);
  const lead = teamId ? ((await opsLeadsOf(tx, [teamId], now)).get(teamId) ?? null) : null;
  const ticket = later.add(await openOrderTicket(tx, { projectId: o.projectId, orderId, type: 'QC_WAITING', actorId, at: now, ownerName: lead?.fullName ?? 'Ops Lead', extra: [lead?.id ?? null] }));
  await writeAudit(tx, {
    entity: 'ORDER',
    entityId: o.id,
    action: 'STAGE_CHANGE',
    actorId,
    changes: { opsStage: [changed.from, 'QC'] },
    meta: { projectId: o.projectId, orderNumber: label(o), via, ticketId: ticket.ticketId },
  });
  // v4 UI wording, Notifications: "QC waiting" to the Ops Lead (or backup).
  if (lead && lead.id !== actorId) {
    const client = o.project.clientUserId;
    const text = `${byName} submitted ${client} #${label(o)} for QC`;
    notices.push(
      await notify(
        tx,
        [lead.id],
        NOTIFICATION_TYPE.QC_WAITING,
        { projectId: o.projectId, orderId, orderNumber: label(o), ticketId: ticket.ticketId, text, projectName: o.project.name, clientName: client, byId: actorId, actorName: byName, time: now.toISOString(), popup: true },
        { push: { userIds: [lead.id], notice: { title: 'QC waiting', body: text, tag: `qc-${orderId}`, url: urlOf(o.projectId), type: NOTIFICATION_TYPE.QC_WAITING } } },
      ),
    );
  }
  return { ticketId: ticket.ticketId };
};

/** Loads an order for a held post inside its transaction (T-338). */
export const loadQcOrder = (db: Tx | typeof prisma, id: string) => loadOrder(db, id);

/** T-338: the order's message held for QC (PENDING), newest first; null when it has none. */
const pendingItemOf = (tx: Tx, orderId: string) =>
  tx.workItem.findFirst({
    where: { orderId, qcState: 'PENDING', cancelledAt: null },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, projectId: true, kind: true, body: true, updateType: true, createdById: true },
  });

/**
 * T-338 / ADR 0072: QC pass on a held message. It becomes visible to Sales as written (status New), with the grey
 * line "QC passed" on it, the turn moves to Sales and Sales hears of it. Returns what to send after commit.
 */
const releaseHeld = async (tx: Tx, tree: OrgTree, held: NonNullable<Awaited<ReturnType<typeof pendingItemOf>>>, actorId: string, now: Date, later: Later) => {
  const { count } = await tx.workItem.updateMany({ where: { id: held.id, qcState: 'PENDING' }, data: { qcState: 'PASSED', qcById: actorId, qcAt: now, status: 'NEW' } });
  if (count !== 1) throw new AppError(409, CHANGED);
  const orderId = (await tx.workItem.findUniqueOrThrow({ where: { id: held.id }, select: { orderId: true } })).orderId;
  // The post now reaches Sales: it moves the turn and answers the poster's tickets, as a direct post does.
  for (const a of await moveTurn(tx, { projectId: held.projectId, side: 'OPERATION', itemId: held.id, kind: held.kind, orderId, actorId: held.createdById, at: now })) later.add(a);
  const answered = await closeTicketsOnReply(tx, { projectId: held.projectId, orderId, itemId: held.id, kind: held.kind, side: 'OPERATION', actorId: held.createdById, at: now });
  for (const p of answered.publish) later.add({ publish: p });
  const n = await projectNotice(tx, tree, held.projectId, {
    type: NOTIFICATION_TYPE.WORK_ITEM_NEW,
    to: ['SALES'],
    fromSide: 'OPERATION',
    actorId: held.createdById,
    itemId: held.id,
    popup: true,
    kind: held.kind,
    updateType: held.updateType,
    preview: held.body,
  }, now);
  later.add(n);
  const project = await tx.project.findUniqueOrThrow({ where: { id: held.projectId }, select: noticeProjectSelect });
  later.add({ publish: () => announceWorkChange(tree, project, actorId) });
  if (held.kind === 'WORK_UPDATE') later.add({ publish: () => postToGroup(held.projectId, held.createdById, held.id, held.body) });
};

/** The order's members only (not a helper, not the Lead for them; ADR 0155: any member). Stage QC and a QC_WAITING ticket for the Lead. */
export const submitForQc = async (actor: Actor, orderId: string, now: Date = new Date()) => {
  if (!isWriter(actor)) throw new AppError(403, VIEW_ONLY);
  const before = await loadOrder(prisma, orderId);
  if (!isMember(before, actor.id)) throw new AppError(403, ONLY_ASSIGNEE);
  // ADR 0132: the project type's files are optional; Submit for QC never waits for them.
  const later = afterCommit();
  const notices: { publish: () => Promise<void> }[] = [];
  await prisma.$transaction(async (tx) => {
    const o = await loadOrder(tx, orderId);
    if (!isMember(o, actor.id)) throw new AppError(403, ONLY_ASSIGNEE);
    if (o.opsStage === 'QC') throw new AppError(409, ALREADY_IN_QC);
    if (o.opsStage === 'DONE') throw new AppError(409, ORDER_CLOSED);
    if (!SUBMIT_FROM.includes(o.opsStage)) throw new AppError(409, cannotSubmitFrom(o.opsStage));
    await enterQc(tx, o, actor.id, now, later, notices, 'SUBMIT_QC');
    // T-333 / ADR 0070 §2: Submit for QC is an Operation post; the thread waits on Sales.
    for (const a of await moveTurn(tx, { projectId: o.projectId, side: 'OPERATION', itemId: null, kind: 'SUBMIT_QC', orderId, actorId: actor.id, at: now })) later.add(a);
  });
  await later.send();
  await sendAll(notices, 'QC waiting', orderId);
  return { orderId, stage: 'QC' as const, message: SUBMITTED };
};

// ───────────────────────── QC pass and Send back ─────────────────────────

/**
 * The Lead of the order's team, a Head or Manager above it, Super Admin, or the backup standing in today. ADR 0142
 * follow-up: also the Lead (or the same people) of the assignee's team when that is an extra team. Never the assignee.
 */
const requireChecker = async (actor: Actor, tree: OrgTree, o: OrderRow, now: Date) => {
  if (!isWriter(actor)) throw new AppError(403, VIEW_ONLY);
  const main = teamOf(o);
  const own = await qcTeamOf(prisma, o);
  if (!(await canLeadTeam(actor, tree, main, now)) && !(own !== main && (await canLeadTeam(actor, tree, own, now)))) throw new AppError(403, QC_NOT_ALLOWED);
  if (isMember(o, actor.id)) throw new AppError(403, OWN_ORDER);
};

export const qcPassBodySchema = z
  .object({ checklist: z.object({ matchesRequest: z.boolean().optional(), linksWork: z.boolean().optional(), checkedDevices: z.boolean().optional(), messageClear: z.boolean().optional() }).strict().optional() })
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
    // T-338 / ADR 0072: QC pass releases the message held for QC. A held Draft sends the order back to In progress; a
    // Delivery, or a Submit for QC with no held message, asks Sales to deliver.
    const held = await pendingItemOf(tx, orderId);
    const draft = held?.updateType === 'DRAFT';
    const to: OpsStage = draft ? 'IN_PROGRESS' : 'DELIVERY_REQUESTED';
    const changed = later.add(await setOpsStage(tx, { orderId, to, actorId: actor.id, byName, at: now, onlyFrom: ['QC'] }));
    if (!changed) throw new AppError(409, CHANGED);
    await logQc(tx, o, 'QC_PASSED', actor.id, { checklist, byName, line: `QC passed by ${byName}`, ...(held ? { updateType: held.updateType } : {}) }, now, held?.id);
    for (const p of await closeOrderTickets(tx, orderId, ['QC_WAITING'], actor.id, now)) later.add({ publish: p });
    if (held) await releaseHeld(tx, tree, held, actor.id, now, later);
    if (draft) {
      await writeAudit(tx, { entity: 'ORDER', entityId: o.id, action: 'QC_PASS', actorId: actor.id, changes: { opsStage: ['QC', to] }, meta: { projectId: o.projectId, orderNumber: label(o), checklist, itemId: held.id } });
      return { ticketId: null, ownerId: null, itemId: held.id, stage: to };
    }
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
    const owner = ticket.owner.userId;
    if (ticket.created && owner && owner !== actor.id) {
      const client = o.project.clientUserId;
      const text = `${client} #${label(o)} passed QC. Deliver it to the client.`;
      notices.push(
        await notify(
          tx,
          [owner],
          NOTIFICATION_TYPE.REQUEST_DELIVERY,
          { projectId: o.projectId, orderId, orderNumber: label(o), ticketId: ticket.ticketId, itemId: bubble.id, text, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString(), popup: true },
          { push: { userIds: [owner], notice: { title: 'Ready to deliver', body: text, tag: `deliver-${orderId}`, url: urlOf(o.projectId), type: NOTIFICATION_TYPE.REQUEST_DELIVERY } } },
        ),
      );
    }
    return { ticketId: ticket.ticketId, ownerId: owner, itemId: bubble.id, stage: 'DELIVERY_REQUESTED' as OpsStage };
  });
  await later.send();
  await sendAll(notices, 'Request delivery', orderId);
  return { orderId, stage: out.stage, ticketId: out.ticketId, ownerId: out.ownerId, itemId: out.itemId, checklist, message: out.stage === 'DELIVERY_REQUESTED' ? PASSED : PASSED_DRAFT };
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
    const changed = later.add(await setOpsStage(tx, { orderId, to: 'QC_FAILED', actorId: actor.id, byName, at: now, onlyFrom: ['QC'] }));
    if (!changed) throw new AppError(409, CHANGED);
    // T-338 / ADR 0072: the held message is rejected with the note; Sales never sees it, nor the note.
    const held = await pendingItemOf(tx, orderId);
    if (held) {
      const { count } = await tx.workItem.updateMany({ where: { id: held.id, qcState: 'PENDING' }, data: { qcState: 'FAILED', qcById: actor.id, qcAt: now, qcNote: notes } });
      if (count !== 1) throw new AppError(409, CHANGED);
    }
    // The notes are the message to the members: a thread line on the order, and the "Sent back" notice.
    const members = toRefs(o.assignees);
    await logQc(
      tx,
      o,
      'QC_SENT_BACK',
      actor.id,
      { notes, byName, toUserId: o.assigneeId, toName: o.assignee?.fullName ?? null, toUserIds: members.map((m) => m.id), toNames: members.map((m) => m.name), line: `Sent back by ${byName}` },
      now,
      held?.id,
    );
    for (const p of await closeOrderTickets(tx, orderId, ['QC_WAITING'], actor.id, now)) later.add({ publish: p });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'QC_SEND_BACK',
      actorId: actor.id,
      changes: { opsStage: ['QC', 'QC_FAILED'] },
      meta: { projectId: o.projectId, orderNumber: label(o), notes },
    });
    // T-338: the member who wrote the held message hears too, when it is not a member of the order (a helper).
    const toIds = [...new Set([...members.map((m) => m.id), held?.createdById ?? null])].filter((x): x is string => !!x && x !== actor.id);
    if (toIds.length) {
      const client = o.project.clientUserId;
      const words = notes.length > FIRST_WORDS ? `${notes.slice(0, FIRST_WORDS).trimEnd()}…` : notes;
      const text = `${byName} sent ${client} back: ${words}`;
      notices.push(
        await notify(
          tx,
          toIds,
          NOTIFICATION_TYPE.QC_SENT_BACK,
          { projectId: o.projectId, orderId, orderNumber: label(o), ...(held ? { itemId: held.id } : {}), notes, text, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString(), popup: true },
          { push: { userIds: toIds, notice: { title: `Sent back · ${client}`, body: text, tag: `qc-${orderId}`, url: urlOf(o.projectId), type: NOTIFICATION_TYPE.QC_SENT_BACK } } },
        ),
      );
    }
    return { assigneeName: members.length ? members.map((m) => m.name).join(', ') : null };
  });
  await later.send();
  await sendAll(notices, 'Sent back', orderId);
  return { orderId, stage: 'QC_FAILED' as const, notes, message: out.assigneeName ? sentBackTo(out.assigneeName) : 'Sent back.' };
};

// ───────────────────────── QC list ─────────────────────────

/** Orders in QC for the teams the caller leads, manages or stands in for today; oldest submit first. */
export const qcList = async (actor: Actor, tree: OrgTree, filter?: DeskFilter, now: Date = new Date()) => {
  const { teams, sales } = await deskTeamsOf(actor, tree, filter, now);
  if (teams.length === 0) throw new AppError(403, QC_LIST_NOT_ALLOWED);
  // The caller's QC scope: orders of the Operation teams they lead, manage or stand in for. Only such a caller gets
  // this far, so the held messages below never reach a Sales reader.
  // ADR 0142 follow-up: also the orders of a project where one of those teams is an extra team, worked by its member.
  // ADR 0147: only orders of the Current KAM tab (or made in the portal).
  const inScope: Prisma.OrderWhereInput = {
    AND: [sales, currentTabOrderWhere()],
    OR: [
      { deliveredByTeamId: { in: teams } },
      { ...USES_PROJECT_TEAM, project: { teamId: { in: teams } } },
      { project: { extraTeams: { some: { teamId: { in: teams } } } }, assignees: { some: { user: { memberships: { some: { unitId: { in: teams } } } } } } },
    ],
  };
  const [rows, results] = await Promise.all([
    prisma.order.findMany({
      where: { opsStage: 'QC', ...inScope },
      select: {
        ...orderSelect,
        deadlineAt: true,
        internalDeadlineAt: true,
        priority: true,
        tickets: { where: { type: 'QC_WAITING', status: 'OPEN' }, select: { id: true, openedAt: true }, take: 1 },
        // ADR 0102 §5: the links and uploads the project type asks for, which QC has to open too.
        files: { orderBy: { createdAt: 'asc' }, select: { label: true, url: true, key: true, name: true } },
        // ADR 0102: the message held for QC (the newest one), with its files, for the Quality check page.
        workItems: {
          where: { qcState: 'PENDING', cancelledAt: null },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { body: true, updateType: true, createdAt: true, createdBy: { select: { fullName: true } }, attachments: { orderBy: { createdAt: 'asc' }, select: { key: true, name: true, contentType: true, size: true } } },
        },
      },
    }),
    // ADR 0102: the last hundred QC results in the same scope, newest first.
    prisma.workEvent.findMany({
      where: { type: { in: ['QC_PASSED', 'QC_SENT_BACK'] }, order: inScope },
      orderBy: { id: 'desc' },
      take: CHECKED_SHOWN,
      select: {
        type: true,
        projectId: true,
        orderId: true,
        createdAt: true,
        actor: { select: { fullName: true } },
        item: { select: { body: true } },
        order: { select: { orderNumber: true, orderKey: true, project: { select: { clientUserId: true } } } },
      },
    }),
  ]);
  const qcTeams = await assigneeTeamsOf(prisma, rows.map(assigneeInput));
  const orders = rows
    .map((r, i) => ({
      orderId: r.id,
      projectId: r.projectId,
      orderNumber: label(r),
      client: r.project.clientUserId,
      projectName: r.project.name,
      teamId: qcTeams[i],
      assignee: r.assigneeId ? { id: r.assigneeId, name: r.assignee?.fullName ?? null } : null,
      assignees: toRefs(r.assignees),
      priority: r.priority,
      deadlineAt: r.deadlineAt,
      internalDeadlineAt: r.internalDeadlineAt,
      ticketId: r.tickets[0]?.id ?? null,
      submittedAt: r.tickets[0]?.openedAt ?? null,
      message: r.workItems[0]?.body ?? null,
      updateType: r.workItems[0]?.updateType ?? null,
      sentBy: r.workItems[0]?.createdBy.fullName ?? null,
      sentAt: r.workItems[0]?.createdAt ?? null,
      files: r.workItems[0]?.attachments ?? [],
      orderFiles: r.files,
    }))
    .sort((a, b) => (a.submittedAt?.getTime() ?? Infinity) - (b.submittedAt?.getTime() ?? Infinity));
  const checked = results.flatMap((e) =>
    e.orderId && e.order
      ? [{
          orderId: e.orderId,
          projectId: e.projectId,
          client: e.order.project.clientUserId,
          orderNumber: label(e.order),
          message: e.item?.body ?? null,
          result: e.type === 'QC_PASSED' ? ('APPROVED' as const) : ('SENT_BACK' as const),
          by: e.actor?.fullName ?? null,
          at: e.createdAt,
        }]
      : [],
  );
  return { teams, checklist: CHECKLIST.map((key) => ({ key, label: CHECKLIST_LABEL[key] })), orders, checked };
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
  const data = await qcList(actor, tree, deskFilterOf(req.query, QC_LIST_NOT_ALLOWED));
  sendResponse(res, { statusCode: 200, success: true, message: 'QC', data });
});
