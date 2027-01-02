import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { parseKey } from '../File/file.service';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { closeTicketsByCause, closeTicketsOnReply, openTicketForItem } from '../Ticket/ticket.service';
import { actingSide, adminActs, isBdtProject, canTakeOver, follows, otherSide, projectTeamIds, SIDE_LABEL, workScope, type Side } from './work.access';
import { BDT_MESSAGES_ONLY, KIND_SIDE, MEETING_LINK_MAX, MIN_TEXT, NO_TEXT_KINDS, PROGRESS_STEP, QUICK_PHRASE_ACTIONS, REAL_KINDS, REQUEST_KINDS, sendsKind, TICKET_KINDS, UNDO_WINDOW_MS, type PostKind, type UpdateType } from './work.constant';
import { eventSelect, eventView, getProject, itemFor, itemSelect, loadProject, NOT_FOUND, sidesOf, withJoinNames, type ProjectRow } from './work.service';
import { keepNotHeld } from './work.holding';
import { announceWorkChange, projectEventPeople, sideTeamId, workNotice } from './work.notify';
import { assigneeTeamOf, memberIdsOf, opsTeamOf } from '../Ticket/ticket.owner';
import { canLeadTeam } from './work.assign';
import { ALREADY_IN_QC, canEnterQc, cannotSubmitFrom, enterQc, loadQcOrder, submitForQc } from './work.qc';
import { postToGroup } from './work.group';
import { features, requireFeature } from '../../config/features';
import { afterCommit, bdtDeliveryPosted, dailyLogPosted, setOpsStage, STAGE_LABEL } from './work.stage';
import { moveTurn } from './work.turn';
import { requireThreadOpen } from './work.archive';
import { canDeleteItem, inQc } from './work.itemRules';
import { notHeldWhere } from './work.qcgate';
import type { PostBody, StatusBody } from './work.validation';
import { requireCleanText } from '../Flow/flow.words';
import { keepMentionTokens, notifyOrderMentions, renderMentionTexts, resolveOrderMentions } from './work.mentions';

// ADR 0033: posting and the status moves. Every change writes one WorkEvent carrying the actor's side, and
// bumps Project.workActivityAt. Status writes are guarded on the old status and owner, so two people tapping at
// once cannot both win.

const READ_ONLY = 'You can only view this project';
const VIEW_ONLY = 'You have view-only access.';
const RACED = 'Someone else just changed this. Refresh the project.';
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

type Tx = Prisma.TransactionClient;
/** ADR 0059: internal callers (maintenance create) may leave the type out; it then reads UPDATE. */
type PostInput = Omit<PostBody, 'updateType' | 'progress' | 'meeting'> & { updateType?: UpdateType; progress?: PostBody['progress']; meeting?: PostBody['meeting'] };
type EventInput = { projectId: string; itemId?: string; orderId?: string | null; type: Prisma.WorkEventCreateInput['type']; actorId: string; side: Side | null; meta?: Record<string, unknown> };

export const logEvent = async (tx: Tx, e: EventInput, at: Date = new Date()) => {
  await tx.workEvent.create({
    data: {
      projectId: e.projectId,
      itemId: e.itemId ?? null,
      // Left out, the database trigger stamps the project's current order (ADR 0060).
      ...(e.orderId ? { orderId: e.orderId } : {}),
      type: e.type,
      actorId: e.actorId,
      meta: { side: e.side, ...(e.meta ?? {}) } as Prisma.InputJsonValue,
      createdAt: at,
    },
  });
  await tx.project.update({ where: { id: e.projectId }, data: { workActivityAt: at } });
};

const leadOrderSelect = {
  assigneeId: true,
  assignees: { orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { userId: true } },
  deliveredByTeamId: true,
  project: { select: { teamId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const satisfies Prisma.OrderSelect;

/**
 * The Lead of the order's team (or a Head or Manager above it, Super Admin, the backup standing in today). ADR 0142
 * follow-up: the same people of the assignee's team count too when that is an extra team of the project (ADR 0155:
 * of any member's team).
 */
const leadsOrder = async (actor: Actor, tree: OrgTree, o: Prisma.OrderGetPayload<{ select: typeof leadOrderSelect }>): Promise<boolean> => {
  const main = opsTeamOf({ order: o, project: o.project });
  if (await canLeadTeam(actor, tree, main)) return true;
  const own = await assigneeTeamOf(prisma, { base: main, mainTeamId: o.project.teamId, extraTeamIds: o.project.extraTeams.map((e) => e.teamId), assigneeId: o.assigneeId, assigneeIds: memberIdsOf(o) });
  return own !== main && canLeadTeam(actor, tree, own);
};

export const ORDER_NOT_ON_PROJECT = 'Pick one of the project orders';
export const NOT_YOUR_ORDER = 'You can only post on your own orders.';
export const ORDER_IS_CLOSED = 'This order is closed.';
export const HELD_FOR_QC = 'Sent to your Lead for QC. Sales sees it once QC passes.';

/**
 * T-325 / ADR 0068 §4: the order a post names. It must belong to the project and not be Done. On the Operation side
 * the poster must be its assignee, a helper on the project, the Lead of the order's team (or a Head or Manager above
 * it, Super Admin, the backup standing in today), or the order has nobody assigned yet. Returns the order id.
 */
export const orderForPost = async (actor: Actor, tree: OrgTree, projectId: string, side: Side, orderId: string): Promise<string> => {
  const o = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, projectId: true, opsStage: true, ...leadOrderSelect },
  });
  // Another project's order is reported as not found, so its id tells nothing.
  if (!o || o.projectId !== projectId) throw new AppError(404, ORDER_NOT_ON_PROJECT);
  if (o.opsStage === 'DONE') throw new AppError(409, ORDER_IS_CLOSED);
  // ADR 0155: any member of the order posts on it.
  const members = memberIdsOf(o);
  if (side === 'OPERATION' && members.length && !members.includes(actor.id)) {
    const helper = await prisma.projectHelper.findFirst({ where: { projectId, userId: actor.id }, select: { projectId: true } });
    if (!helper && !(await leadsOrder(actor, tree, o))) throw new AppError(403, NOT_YOUR_ORDER);
  }
  return o.id;
};

const requireSide = (actor: Actor, tree: OrgTree, p: ProjectRow): Side => {
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const side = actingSide(actor, workScope(actor, tree), sidesOf(p));
  if (!side) throw new AppError(403, READ_ONLY);
  return side;
};

const receivingTeamId = (p: ProjectRow, fromSide: Side): string | null => sideTeamId(p, otherSide(fromSide));

export const checkFiles = (actor: Actor, files: PostBody['attachments']) => {
  for (const f of files) {
    const key = parseKey(f.key);
    if (!key || key.purpose !== 'WORK_ATTACHMENT' || key.uploaderId !== actor.id) throw new AppError(400, 'The attachment is not a valid upload');
    if (!ALLOWED_TYPES.has(f.contentType)) throw new AppError(400, 'Only images and PDFs can be attached');
  }
};

/**
 * T-338 / ADR 0072, changed by ADR 0102 §4: only an Operation Delivery is held for QC, unless the poster may check QC
 * on the order's team (its Lead, the backup standing in today, a Head or Manager above it, Super Admin), who posts
 * straight to Sales. A Draft goes straight to Sales for everyone.
 */
const holdsForQc = async (actor: Actor, tree: OrgTree, side: Side, updateType: UpdateType, orderId: string | null): Promise<boolean> => {
  if (side !== 'OPERATION' || updateType !== 'DELIVERY') return false;
  if (!orderId) throw new AppError(409, NO_ORDER_YET);
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: leadOrderSelect });
  return !(await leadsOrder(actor, tree, o));
};

/**
 * T-338 / ADR 0072, narrowed by ADR 0102 §26: with Daily log off, an Operation post on an order in To do moves it to
 * In progress, but only once somebody has the order and the checklist is confirmed. A message never skips those steps.
 */
const firstPostMoves = async (tx: Tx, orderId: string | null, at: Date) => {
  if (features.dailyLog || !orderId) return null;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { checklistConfirmedAt: true, _count: { select: { assignees: true } } } });
  if (!o?._count.assignees || !o.checklistConfirmedAt) return null;
  return setOpsStage(tx, { orderId, to: 'IN_PROGRESS', actorId: null, at, onlyFrom: ['TODO'] });
};

// ───────────────────────── Open and closed (ADR 0038) ─────────────────────────

/**
 * Any message puts the project back in the Open tab. The note "Reopened by <name>'s message" is written only when
 * the project was closed before, and before the message itself, so the history reads in order.
 */
const reopenIfClosed = async (tx: Tx, projectId: string, actorId: string, side: Side, at: Date): Promise<boolean> => {
  const { count } = await tx.project.updateMany({ where: { id: projectId, workOpen: false }, data: { workOpen: true } });
  if (count !== 1) return false;
  const p = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { workClosedAt: true } });
  if (!p.workClosedAt) return true;
  const byName = (await tx.user.findUnique({ where: { id: actorId }, select: { fullName: true } }))?.fullName ?? null;
  await logEvent(tx, { projectId, type: 'REOPENED', actorId, side, meta: { byName } }, at);
  return true;
};

/** Anyone acting on either side closes it for both. No confirm, no undo; items and labels stay as they are. */
export const close = async (actor: Actor, tree: OrgTree, projectId: string) => {
  const p = await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  const side = requireSide(actor, tree, p);
  const now = new Date();
  const closed = await prisma.$transaction(async (tx) => {
    const { count } = await tx.project.updateMany({ where: { id: projectId, workOpen: true }, data: { workOpen: false, workClosedAt: now } });
    if (count !== 1) return false;
    await logEvent(tx, { projectId, type: 'CLOSED', actorId: actor.id, side }, now);
    return true;
  });
  if (closed) await announceWorkChange(tree, p, actor.id);
  return getProject(actor, tree, projectId, { peek: true });
};

// ───────────────────────── Posting ─────────────────────────

/** T-289: Daily log progress, 0 to 100 in steps of 10; refused on any other kind. */
const checkProgress = (kind: PostKind, progress: number | undefined): number | null => {
  if (kind !== 'DAILY_LOG') {
    if (progress !== undefined) throw new AppError(400, 'Only a Daily log has a progress');
    return null;
  }
  if (progress === undefined) throw new AppError(400, 'Pick the progress for this Daily log');
  if (!Number.isInteger(progress) || progress < 0 || progress > 100 || progress % PROGRESS_STEP !== 0) {
    throw new AppError(400, 'Pick a progress from 0 to 100%, in steps of 10');
  }
  return progress;
};

type MeetingInput = { when: Date; link: string | null; joinIds: string[] };

const HTTPS_LINK = /^https:\/\/[^\s/?#]+\.[^\s]*$/i;

/** T-308 / ADR 0061: an optional meeting link, https:// only, at most 500 characters. Null when empty. */
export const meetingLink = (raw: string | undefined): string | null => {
  const link = raw ? stripTags(raw).trim() : '';
  if (!link) return null;
  if (link.length > MEETING_LINK_MAX || !HTTPS_LINK.test(link)) throw new AppError(400, 'Paste the full meeting link, starting with https://');
  return link;
};

/** T-308 / ADR 0061: only people who can see the project may be listed; any other id is dropped. */
const visibleJoins = async (tree: OrgTree, p: ProjectRow, ids: string[]): Promise<string[]> => {
  if (ids.length === 0) return [];
  const allowed = new Set(await projectEventPeople(prisma, tree, p));
  return [...new Set(ids)].filter((id) => allowed.has(id));
};

/** T-289: a Meeting needs a future time; link (https only, T-308) and who joins are optional. Refused on any other kind. */
const checkMeeting = (kind: PostKind, m: PostBody['meeting'], now: Date): MeetingInput | null => {
  if (kind !== 'MEETING') {
    if (m !== undefined) throw new AppError(400, 'Only a Meeting has a meeting time');
    return null;
  }
  if (!m?.scheduledAt) throw new AppError(400, 'Pick a date and time for the meeting.');
  const when = new Date(m.scheduledAt);
  if (Number.isNaN(when.getTime())) throw new AppError(400, 'Pick a date and time for the meeting.');
  if (when.getTime() <= now.getTime()) throw new AppError(400, 'Pick a time in the future');
  return { when, link: meetingLink(m.link), joinIds: m.joinIds ?? [] };
};

/** `noticeType` replaces the usual notification (ADR 0040: a new maintenance project sends one notice, not two). */
/** ADR 0095 §4 (2026-12-14): one person may post at most 10 messages a minute in one project thread. */
export const BDT_THREADS_CLOSED = 'BDT now sends updates from Send update.';
/** ADR 0123: BDT order threads take no new posts. Only the ADR 0104 tests switch it off to build old threads. */
export const bdtThreads = { closed: true };
export const POST_RATE: { max: number; windowMs: number } = { max: 10, windowMs: 60_000 };
export const FOLLOWER_MESSAGES_ONLY = 'This project moved to another team. You can send messages here; its new team handles the work.';
export const TOO_FAST = 'You can send up to 10 messages a minute. Wait a moment and try again.';
const requirePostRate = async (projectId: string, actorId: string) => {
  const recent = await prisma.workItem.count({ where: { projectId, createdById: actorId, createdAt: { gte: new Date(Date.now() - POST_RATE.windowMs) } } });
  if (recent >= POST_RATE.max) throw new AppError(429, TOO_FAST);
};

/**
 * ADR 0121: the side a Super Admin's post counts for when they are on neither team. Draft, Delivery, Daily log and
 * Request info are Operation posts; the Sales kinds are Sales posts; a plain message is `neutral`: it moves no turn,
 * answers no ticket or request and waits on nobody (saved as Done).
 */
export const adminPostSide = (kind: PostKind, updateType: UpdateType): { side: Side; neutral: boolean } =>
  kind === 'WORK_UPDATE' && updateType === 'UPDATE' ? { side: 'SALES', neutral: true } : { side: KIND_SIDE[kind], neutral: false };

export const post = async (actor: Actor, tree: OrgTree, projectId: string, body: PostInput, opts: { noticeType?: NotificationType } = {}) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  // ADR 0123: the old BDT order threads are read-only; BDT sends updates from Send update.
  if (bdtThreads.closed && isBdtProject(scope, sidesOf(p))) throw new AppError(403, BDT_THREADS_CLOSED);
  const admin = adminActs(actor, scope, sidesOf(p));
  const asAdmin = admin ? adminPostSide(body.kind, body.updateType ?? 'UPDATE') : null;
  const side = asAdmin ? asAdmin.side : requireSide(actor, tree, p);
  const neutral = !!asAdmin?.neutral;
  // ADR 0078: no posts 14 days after delivery.
  await requireThreadOpen(p);
  await requirePostRate(projectId, actor.id);
  // ADR 0153: a reply names a message of this thread that is still there.
  if (body.replyToId) {
    const to = await prisma.workItem.findFirst({ where: { id: body.replyToId, projectId, cancelledAt: null }, select: { id: true } });
    if (!to) throw new AppError(400, 'That message is not in this thread');
  }
  // ADR 0059: only a work update can be a Draft or a Delivery.
  const updateType = body.updateType ?? 'UPDATE';
  // ADR 0104: a BDT order takes messages and Deliveries, nothing else.
  const bdt = isBdtProject(scope, sidesOf(p));
  if (bdt && (!REAL_KINDS.includes(body.kind) || updateType === 'DRAFT')) throw new AppError(400, BDT_MESSAGES_ONLY);
  if (updateType !== 'UPDATE' && body.kind !== 'WORK_UPDATE') throw new AppError(400, 'Only a work update can be a Draft or a Delivery');
  // T-308: Sales sends a plain work update as its "Message"; Draft and Delivery stay Operation only.
  // T-338 / ADR 0072 (amends ADR 0068 §5): Operation sends Draft and Delivery again; a member's goes through QC.
  if (!sendsKind(body.kind, updateType, side)) throw new AppError(403, `Only ${SIDE_LABEL[KIND_SIDE[body.kind]]} can send this`);
  // T-338: with Daily log turned off, the server refuses Daily log posts.
  if (body.kind === 'DAILY_LOG') requireFeature('dailyLog');
  // ADR 0097 §11: someone who only kept the thread after a team change (ADR 0096) sends plain messages; the order's
  // Draft, Delivery, Daily log and Request info belong to the new team.
  // ADR 0142 follow-up: a member of any of the project's teams (main or extra) is not a follower only.
  const onTeam = projectTeamIds(sidesOf(p)).some((t) => scope.opsTeams.has(t));
  const followerOnly = side === 'OPERATION' && !onTeam && follows(scope, sidesOf(p));
  if (followerOnly && !(body.kind === 'WORK_UPDATE' && updateType === 'UPDATE')) throw new AppError(403, FOLLOWER_MESSAGES_ONLY);
  // T-325: the order the post is about, checked against the caller; none named means the project's current order.
  const chosenOrder = body.orderId ? await orderForPost(actor, tree, projectId, side, body.orderId) : null;
  const holdOrderId = side === 'OPERATION' && updateType !== 'UPDATE' ? (chosenOrder ?? (await prisma.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } }))?.currentOrderId ?? null) : null;
  const held = !bdt && (await holdsForQc(actor, tree, side, updateType, holdOrderId));
  if (held) {
    const o = await loadQcOrder(prisma, holdOrderId!);
    if (o.opsStage === 'QC') throw new AppError(409, ALREADY_IN_QC);
    if (!canEnterQc(o.opsStage)) throw new AppError(409, cannotSubmitFrom(o.opsStage));
    // ADR 0132: the project type's files are optional, so a Delivery never waits for them.
  }

  const now = new Date();
  const progress = checkProgress(body.kind, body.progress);
  const meeting = checkMeeting(body.kind, body.meeting, now);
  if (meeting) meeting.joinIds = await visibleJoins(tree, p, meeting.joinIds);

  // T-308: Client wants update keeps no text or files; Request info carries them (both optional).
  const noText = NO_TEXT_KINDS.includes(body.kind);
  const text = noText ? '' : keepMentionTokens(stripTags(body.body).trim());
  const files = noText ? [] : body.attachments;
  if (!noText) {
    if (body.kind === 'DAILY_LOG' && text.length < MIN_TEXT) throw new AppError(400, "Write a short note about today's work.");
    // A Meeting's card (time, link, who joins) is its content and a Request info may go bare; a note is optional.
    const textOptional = body.kind === 'MEETING' || body.kind === 'ASK_FEEDBACK';
    if (!textOptional && text.length < MIN_TEXT && files.length === 0) throw new AppError(400, 'Write a message or attach a file');
    checkFiles(actor, files);
  }
  // ADR 0102 §7: an Operation Draft or Delivery may not carry a restricted word, an email address or a phone number.
  if (side === 'OPERATION' && updateType !== 'UPDATE') await requireCleanText(text, projectId);
  // ADR 0159: the people the text mentions, checked against the order the message lands on. A message held for QC
  // notifies no Sales person, who cannot see it yet.
  const hasTokens = text.includes('<@');
  const mentionOrderId = !hasTokens ? null : held ? holdOrderId : (chosenOrder ?? (await prisma.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } }))?.currentOrderId ?? null);
  const mentioned = hasTokens ? await resolveOrderMentions(projectId, mentionOrderId, actor.id, text) : { recipients: [], people: [] };
  const mentionIds = held ? mentioned.recipients.filter((id) => !mentioned.people.some((m) => m.id === id && (m.role === 'SALES' || m.role === 'SALES_LEAD'))) : mentioned.recipients;
  const [plain] = await renderMentionTexts([text]);

  let itemId = '';
  let reopened = false;
  const closedIds: string[] = [];
  // T-290: what the ticket open and close steps send after commit, and how many log lines they wrote.
  const ticketPublish: (() => Promise<void>)[] = [];
  let ticketEvents = 0;
  const publish = await prisma.$transaction(async (tx) => {
    reopened = await reopenIfClosed(tx, projectId, actor.id, side, now);
    // T-289: a Meeting creates the project meeting (the trigger stamps its orderId). The minute job reminds
    // everyone on the project 30 minutes before (sendProjectMeetingReminders). T-308: the row keeps the link and
    // who joins, and the item points at it, so a reschedule shows on the card.
    const note = meeting && text ? text.slice(0, 500) : null;
    const meetingRow = meeting
      ? await tx.updateMeeting.create({ data: { projectId, scheduledAt: meeting.when, note, link: meeting.link, joinIds: meeting.joinIds, createdById: actor.id }, select: { id: true } })
      : null;
    const item = await tx.workItem.create({
      data: {
        projectId,
        kind: body.kind,
        fromSide: side,
        body: text,
        mentionIds,
        readyToShare: body.kind === 'WORK_UPDATE' && side === 'OPERATION' && body.readyToShare,
        meetingId: meetingRow?.id ?? null,
        updateType,
        // T-338 / ADR 0072: a held message has no status (it waits on nobody) until QC passes.
        // ADR 0121: a Super Admin's plain message is Done from the start, so it waits on nobody either.
        status: held ? null : neutral ? 'DONE' : 'NEW',
        ...(neutral ? { statusChangedAt: now } : {}),
        qcState: held ? 'PENDING' : null,
        createdById: actor.id,
        createdAt: now,
        progress,
        ...(body.replyToId ? { replyToId: body.replyToId } : {}),
        // T-325: the chosen order; left out, the database trigger stamps the project's current order (ADR 0060).
        ...(held ? { orderId: holdOrderId } : chosenOrder ? { orderId: chosenOrder } : {}),
        attachments: { create: files.map((f) => ({ key: f.key, name: stripTags(f.name), contentType: f.contentType, size: f.size })) },
      },
      select: { id: true, orderId: true },
    });
    itemId = item.id;
    await logEvent(tx, { projectId, itemId, orderId: item.orderId, type: 'POSTED', actorId: actor.id, side }, now);
    const mentionNotice = await notifyOrderMentions(tx, mentionIds, { projectId, orderId: item.orderId, itemId, senderId: actor.id, text });
    ticketPublish.push(mentionNotice.publish);

    // T-338 / ADR 0072: a held message goes to QC only. The order moves to QC with the grey line Sales sees, the Lead
    // gets QC waiting; no turn move, no ticket answered, no notice to Sales and no group message until QC passes.
    if (held) {
      const qcLater = afterCommit();
      const qcNotices: { publish: () => Promise<void> }[] = [];
      const o = await loadQcOrder(tx, holdOrderId!);
      if (o.opsStage === 'QC') throw new AppError(409, ALREADY_IN_QC);
      if (!canEnterQc(o.opsStage)) throw new AppError(409, cannotSubmitFrom(o.opsStage));
      await enterQc(tx, o, actor.id, now, qcLater, qcNotices, 'HELD_POST');
      ticketEvents += 2; // the stage line and the QC waiting ticket line
      return async () => {
        await qcLater.send();
        for (const n of qcNotices) await n.publish();
      };
    }

    // T-338: with Daily log off, an Operation post moves an order that is ready for work from To do to In progress.
    if (bdt && updateType === 'DELIVERY' && item.orderId) {
      const sent = await bdtDeliveryPosted(tx, item.orderId, actor.id, now);
      if (sent) ticketPublish.push(sent.publish);
    }

    if (side === 'OPERATION') {
      const started = await firstPostMoves(tx, item.orderId, now);
      if (started) ticketPublish.push(started.publish);
    }

    // T-289: a Daily log sets the progress and the last log time of the item's own order (the 24 h log timer).
    if (progress !== null && item.orderId) {
      await tx.order.update({ where: { id: item.orderId }, data: { progress, lastLogAt: now } });
      // T-295: the first Daily log moves the order from To do to In progress; stage.changed goes out after commit.
      const moved = await dailyLogPosted(tx, item.orderId, now);
      if (moved) ticketPublish.push(moved.publish);
    }
    if (meeting && meetingRow) {
      await logEvent(tx, {
        projectId,
        itemId,
        type: 'MEETING_SCHEDULED',
        actorId: actor.id,
        side,
        meta: { meetingId: meetingRow.id, scheduledAt: meeting.when.toISOString(), note, link: meeting.link, joinIds: meeting.joinIds },
      }, now);
    }
    // ADR 0121: a Super Admin's plain message is seen by both sides and changes nothing else.
    if (neutral) {
      const n = await workNotice(tx, tree, p, { type: opts.noticeType ?? NOTIFICATION_TYPE.WORK_ITEM_NEW, to: ['OPERATION', 'SALES'], fromSide: side, actorId: actor.id, itemId: item.id, popup: true, kind: body.kind, updateType, preview: plain, orderId: item.orderId, exclude: mentionIds }, now);
      return n.publish;
    }
    // T-333 / ADR 0070: every post moves the thread's turn to the other side.
    for (const a of await moveTurn(tx, { projectId, side, itemId, kind: body.kind, orderId: item.orderId, actorId: actor.id, at: now })) ticketPublish.push(a.publish);
    // T-290: the poster's post answers the open tickets of their side that they own now; a ticket kind opens its own.
    const answered = await closeTicketsOnReply(tx, { projectId, orderId: item.orderId, itemId, kind: body.kind, side, actorId: actor.id, at: now });
    ticketPublish.push(...answered.publish);
    ticketEvents += answered.events;
    if (TICKET_KINDS.includes(body.kind)) {
      const opened = await openTicketForItem(tx, { id: itemId, projectId, kind: body.kind, fromSide: side, orderId: item.orderId }, actor.id, now);
      if (opened) {
        ticketPublish.push(opened.publish);
        ticketEvents += 1;
      }
    }

    // Rule 7: a real post closes every open one-tap request from the other side on this project.
    if (REAL_KINDS.includes(body.kind)) {
      const open = await tx.workItem.findMany({
        where: { projectId, fromSide: otherSide(side), kind: { in: [...REQUEST_KINDS] }, status: { in: ['NEW', 'ACKNOWLEDGED'] }, cancelledAt: null },
        select: { id: true, status: true, ownerId: true },
      });
      for (const r of open) {
        const { count } = await tx.workItem.updateMany({
          where: { id: r.id, status: r.status },
          data: { status: 'DONE', ownerId: actor.id, statusChangedAt: now },
        });
        if (count === 1) {
          closedIds.push(r.id);
          await logEvent(tx, {
            projectId,
            itemId: r.id,
            type: 'STATUS_CHANGED',
            actorId: actor.id,
            side,
            meta: { from: r.status, to: 'DONE', prevOwnerId: r.ownerId, auto: true },
          }, now);
        }
      }
    }
    // T-308: the Meeting and Daily log notice lines name the time and the progress (v4 wording, Notifications).
    const extra = meeting ? { scheduledAt: meeting.when.toISOString() } : progress !== null ? { progress } : undefined;
    const n = await workNotice(tx, tree, p, { type: opts.noticeType ?? NOTIFICATION_TYPE.WORK_ITEM_NEW, to: [otherSide(side)], fromSide: side, actorId: actor.id, itemId: item.id, popup: true, kind: body.kind, updateType, preview: plain, orderId: item.orderId, exclude: mentionIds, ...(extra ? { extra } : {}) }, now);
    return n.publish;
  });
  await publish();
  for (const send of ticketPublish) await send();
  // ADR 0056: a reopen changes the Open count for both sides; otherwise only the actor's own side needs the list update.
  // T-338: a held message is announced to Operation only, and reaches the group only when QC passes.
  await announceWorkChange(tree, p, actor.id, held ? ['OPERATION'] : reopened || admin ? undefined : [side]);
  if (body.kind === 'WORK_UPDATE' && !held) await postToGroup(projectId, actor.id, itemId, plain);
  // ADR 0054: answer with what this post wrote (the item, the requests it closed, their events), not the project.
  const [rows, written] = await Promise.all([
    prisma.workItem.findMany({ where: { id: { in: [itemId, ...closedIds] } }, select: itemSelect }),
    // POSTED, one STATUS_CHANGED per closed request and maybe REOPENED: the newest events, so the backward index scan stops early.
    prisma.workEvent.findMany({
      where: { projectId, actorId: actor.id, createdAt: now },
      orderBy: { id: 'desc' },
      take: closedIds.length + 3 + ticketEvents, // + MEETING_SCHEDULED for a Meeting (T-289), + ticket lines (T-290)
      select: eventSelect,
    }),
  ]);
  return { itemId, side, reopened, held, ...(held ? { message: HELD_FOR_QC } : {}), items: await withJoinNames(rows.map(itemFor(actor, scope, p, side))), events: written.reverse().map(eventView) };
};

/**
 * T-308 / ADR 0061: the people a Meeting may list under Who joins: everyone who can see the project (the Operation
 * team's people, the Sales team's Leads and Managers, and the person holding the profile now), by name.
 */
export const meetingPeople = async (actor: Actor, tree: OrgTree, projectId: string) => {
  const p = await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  const [ops, all] = await Promise.all([projectEventPeople(prisma, tree, p, ['OPERATION']), projectEventPeople(prisma, tree, p)]);
  const opsSet = new Set(ops);
  const rows = await prisma.user.findMany({ where: { id: { in: all } }, select: { id: true, fullName: true }, orderBy: { fullName: 'asc' } });
  return rows.map((r) => ({ ...r, side: (opsSet.has(r.id) ? 'OPERATION' : 'SALES') as Side }));
};

export const NO_ORDER_YET = 'This project has no order yet.';

/**
 * One fixed phrase to the other team. T-325 / ADR 0068 §6: the phrase's action decides what happens:
 *   MESSAGE       a QUICK_UPDATE line. No status and no badge; an in-app notification only (ADR 0037).
 *   REQUEST_INFO  a Request info post with the phrase as its text (opens the ticket, the order waits on Sales).
 *   DAILY_LOG     a Daily log with the phrase as its note and the order's progress as it stands.
 *   SUBMIT_QC     Submit for QC (the assignee only).
 * A phrase with stages is refused (409) on an order in another stage. `orderId` names the order; default the current one.
 */
export const quick = async (actor: Actor, tree: OrgTree, projectId: string, phrase: number, orderId?: string) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  if (isBdtProject(scope, sidesOf(p))) throw new AppError(400, BDT_MESSAGES_ONLY);
  const side = requireSide(actor, tree, p);
  await requireThreadOpen(p);
  const def = QUICK_PHRASE_ACTIONS[side][phrase];
  if (!def) throw new AppError(400, 'Pick one of the quick updates');
  // ADR 0095 §4: quick replies count toward the same 10 a minute.
  await requirePostRate(projectId, actor.id);
  const chosen = orderId
    ? await orderForPost(actor, tree, projectId, side, orderId)
    : ((await prisma.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } }))?.currentOrderId ?? null);
  let progress = 0;
  if (def.action !== 'MESSAGE' || def.stages) {
    if (!chosen) throw new AppError(409, NO_ORDER_YET);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: chosen }, select: { opsStage: true, progress: true } });
    if (def.stages && !def.stages.includes(o.opsStage)) throw new AppError(409, `This quick reply does not fit an order in ${STAGE_LABEL[o.opsStage]}.`);
    progress = Math.floor((o.progress ?? 0) / PROGRESS_STEP) * PROGRESS_STEP;
  }
  const base = { readyToShare: false, attachments: [], ...(chosen ? { orderId: chosen } : {}) };
  if (def.action === 'REQUEST_INFO') {
    const r = await post(actor, tree, projectId, { ...base, kind: 'ASK_FEEDBACK', body: def.text });
    return { itemId: r.itemId, action: def.action, project: await getProject(actor, tree, projectId, { peek: true }) };
  }
  if (def.action === 'DAILY_LOG') {
    const r = await post(actor, tree, projectId, { ...base, kind: 'DAILY_LOG', body: def.text, progress });
    return { itemId: r.itemId, action: def.action, project: await getProject(actor, tree, projectId, { peek: true }) };
  }
  if (def.action === 'SUBMIT_QC') {
    await submitForQc(actor, chosen!);
    return { itemId: null, action: def.action, project: await getProject(actor, tree, projectId, { peek: true }) };
  }
  const text = def.text;
  const now = new Date();
  const { itemId, publish, reopened } = await prisma.$transaction(async (tx) => {
    const reopened = await reopenIfClosed(tx, projectId, actor.id, side, now);
    const item = await tx.workItem.create({
      data: { projectId, kind: 'QUICK_UPDATE', fromSide: side, body: text, createdById: actor.id, createdAt: now, ...(chosen && orderId ? { orderId: chosen } : {}) },
      select: { id: true, orderId: true },
    });
    await logEvent(tx, { projectId, itemId: item.id, orderId: item.orderId, type: 'POSTED', actorId: actor.id, side }, now);
    // T-338: with Daily log off, an Operation post moves an order that is ready for work from To do to In progress.
    const started = side === 'OPERATION' ? await firstPostMoves(tx, item.orderId, now) : null;
    const moved = await moveTurn(tx, { projectId, side, itemId: item.id, kind: 'QUICK_UPDATE', orderId: item.orderId, actorId: actor.id, at: now });
    const n = await workNotice(tx, tree, p, { type: NOTIFICATION_TYPE.WORK_QUICK_UPDATE, to: [otherSide(side)], fromSide: side, actorId: actor.id, itemId: item.id, popup: false, kind: 'QUICK_UPDATE', phrase: text }, now);
    return {
      itemId: item.id,
      publish: async () => {
        if (started) await started.publish();
        for (const a of moved) await a.publish();
        await n.publish();
      },
      reopened,
    };
  });
  await publish();
  // ADR 0056: a reopen changes the Open count for both sides; otherwise only the actor's own side needs the list update.
  await announceWorkChange(tree, p, actor.id, reopened ? undefined : [side]);
  return { itemId, action: def.action, project: await getProject(actor, tree, projectId, { peek: true }) };
};

// ───────────────────────── Status moves ─────────────────────────

const itemRef = { id: true, projectId: true, kind: true, fromSide: true, status: true, ownerId: true, createdById: true, createdAt: true, cancelledAt: true, qcState: true, owner: { select: { fullName: true } } } as const;

const loadItem = async (actor: Actor, tree: OrgTree, id: string) => {
  const item = await prisma.workItem.findUnique({ where: { id }, select: itemRef });
  if (!item) throw new AppError(404, 'Item not found');
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, item.projectId, { noTeam: true }).catch(keepNotHeld('Item not found'));
  return { item, p, scope };
};

/** Acknowledged or Done, by the receiving side. The first tap makes the owner; only the owner changes it later. */
export const setStatus = async (actor: Actor, tree: OrgTree, id: string, body: StatusBody) => {
  const { item, p } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  if (item.status === null || item.cancelledAt) throw new AppError(409, 'This item has no status');
  if (side === item.fromSide) throw new AppError(403, `Only ${SIDE_LABEL[otherSide(item.fromSide as Side)]} can change this status`);
  if (item.ownerId && item.ownerId !== actor.id) {
    const owner = item.owner?.fullName ?? 'someone else';
    throw new AppError(409, `Handled by ${owner} · only ${owner} can change this status.`);
  }
  if (body.copied && (item.kind !== 'WORK_UPDATE' || body.status !== 'DONE')) throw new AppError(400, 'Copy for client works on work updates only');
  if (item.status === body.status && item.ownerId === actor.id) return getProject(actor, tree, p.id, { peek: true });

  const now = new Date();
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({
      where: { id, status: item.status, ownerId: item.ownerId },
      data: { status: body.status, ownerId: actor.id, statusChangedAt: now },
    });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, {
      projectId: p.id,
      itemId: id,
      type: 'STATUS_CHANGED',
      actorId: actor.id,
      side,
      meta: { from: item.status, to: body.status, prevOwnerId: item.ownerId, ...(body.copied ? { copied: true } : {}) },
    }, now);
    // ADR 0037: the sending side hears that its item moved. In-app only.
    if (body.status === item.status) return async () => undefined;
    const sender = item.fromSide as Side;
    const n = await workNotice(tx, tree, p, { type: NOTIFICATION_TYPE.WORK_STATUS_CHANGED, to: [sender], fromSide: side, actorId: actor.id, itemId: id, popup: false, kind: item.kind, status: body.status }, now);
    return n.publish;
  });
  await publish();
  return getProject(actor, tree, p.id, { peek: true });
};

/** A leader or manager of the receiving team takes the item over. */
export const takeOver = async (actor: Actor, tree: OrgTree, id: string) => {
  const { item, p, scope } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  if (item.status === null || item.cancelledAt) throw new AppError(409, 'This item has no status');
  // ADR 0142 follow-up: an item Sales sent is received by every Operation team of the project (main or extra).
  const receiving = item.fromSide === 'SALES' ? projectTeamIds({ teamId: receivingTeamId(p, 'SALES'), extraTeamIds: sidesOf(p).extraTeamIds }) : [receivingTeamId(p, item.fromSide as Side)];
  if (side === item.fromSide || !receiving.some((t) => canTakeOver(scope, t))) {
    throw new AppError(403, 'Only a team leader or manager can take over');
  }
  if (!item.ownerId || item.ownerId === actor.id) throw new AppError(409, 'Nobody else owns this item');
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({ where: { id, ownerId: item.ownerId }, data: { ownerId: actor.id } });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, { projectId: p.id, itemId: id, type: 'TOOK_OVER', actorId: actor.id, side, meta: { fromUserId: item.ownerId, fromName: item.owner?.fullName ?? null } }, now);
  });
  return getProject(actor, tree, p.id, { peek: true });
};

/** Reverts the caller's own last status change on the item, within the undo window. */
export const undo = async (actor: Actor, tree: OrgTree, id: string, now: Date = new Date()) => {
  const { item, p } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  const last = await prisma.workEvent.findFirst({
    where: { itemId: id, type: { in: ['STATUS_CHANGED', 'TOOK_OVER'] } },
    orderBy: { id: 'desc' },
    select: { type: true, actorId: true, createdAt: true, meta: true },
  });
  const meta = (last?.meta ?? {}) as { from?: string; to?: string; prevOwnerId?: string | null; undo?: boolean; auto?: boolean };
  const ok =
    last &&
    last.type === 'STATUS_CHANGED' &&
    last.actorId === actor.id &&
    !meta.undo &&
    !meta.auto &&
    now.getTime() - last.createdAt.getTime() <= UNDO_WINDOW_MS &&
    item.status === meta.to &&
    item.ownerId === actor.id;
  if (!ok) throw new AppError(409, 'This can no longer be undone');
  const back = meta.from as 'NEW' | 'ACKNOWLEDGED' | 'DONE';
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({
      where: { id, status: item.status, ownerId: actor.id },
      data: { status: back, ownerId: meta.prevOwnerId ?? null, statusChangedAt: back === 'NEW' ? null : now },
    });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, {
      projectId: p.id,
      itemId: id,
      type: 'STATUS_CHANGED',
      actorId: actor.id,
      side,
      meta: { from: item.status, to: back, prevOwnerId: actor.id, undo: true },
    }, now);
  });
  return getProject(actor, tree, p.id, { peek: true });
};

/** The sender cancels their own item while it is still New. */
export const cancel = async (actor: Actor, tree: OrgTree, id: string) => {
  const { item, p } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  if (item.createdById !== actor.id) throw new AppError(403, 'Only the person who sent it can delete it');
  // T-326: a Daily log already moved the order's progress; it is edited (15 minutes), never deleted.
  if (item.kind === 'DAILY_LOG') throw new AppError(409, 'A Daily log cannot be deleted. You can edit it for 15 minutes.');
  if (item.kind === 'MEETING') throw new AppError(409, 'Cancel the meeting instead.');
  // ADR 0079 / ADR 0097 §8: the author deletes their message for 20 minutes after sending, except one in QC.
  const now = new Date();
  if (!canDeleteItem(actor.id, { ...item, createdBy: { id: item.createdById } }, now.getTime())) {
    if (item.cancelledAt) throw new AppError(409, 'This message was already deleted');
    if (inQc(item.qcState)) throw new AppError(409, 'This is waiting for QC. Ask your Lead to send it back first.');
    throw new AppError(409, 'A message can be deleted for 20 minutes after sending.');
  }
  await requireThreadOpen(p, now);
  const after: (() => Promise<void>)[] = [];
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({ where: { id, cancelledAt: null }, data: { cancelledAt: now } });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, { projectId: p.id, itemId: id, type: 'CANCELLED', actorId: actor.id, side }, now);
    // ADR 0079: the tickets this message opened close with it.
    const tickets = await tx.ticket.findMany({ where: { itemId: id, status: 'OPEN' }, select: { id: true } });
    after.push(...(await closeTicketsByCause(tx, tickets.map((t) => t.id), actor.id, side, now)));
    // The thread no longer waits on a deleted message: point at the sender's previous unanswered one. ADR 0097 §2:
    // when the deleted message was the reply that answered the other side, their question waits again, from the
    // first message of their run (unless the ticket was closed after it).
    const turn = await tx.threadTurn.findUnique({ where: { projectId: p.id }, select: { latestItemId: true, since: true, clearedAt: true, clearedHow: true } });
    if (turn?.latestItemId === id) {
      const live = { projectId: p.id, cancelledAt: null, ...notHeldWhere };
      const prev = turn.since
        ? await tx.workItem.findFirst({
            where: { ...live, fromSide: item.fromSide, createdAt: { gte: turn.since } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
          })
        : null;
      if (prev) await tx.threadTurn.update({ where: { projectId: p.id }, data: { latestItemId: prev.id } });
      else {
        const last = await tx.workItem.findFirst({ where: live, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, fromSide: true, createdAt: true } });
        const closedAfter = !!last && turn.clearedHow === 'CLEARED' && !!turn.clearedAt && turn.clearedAt >= last.createdAt;
        if (!last || closedAfter) await tx.threadTurn.update({ where: { projectId: p.id }, data: { side: null, since: null, latestItemId: null } });
        else {
          // The other side's run: back to the newest message of theirs from the side that is not theirs.
          const before = await tx.workItem.findFirst({
            where: { ...live, fromSide: { not: last.fromSide }, createdAt: { lte: last.createdAt } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { createdAt: true },
          });
          const first = await tx.workItem.findFirst({
            where: { ...live, fromSide: last.fromSide, ...(before ? { createdAt: { gt: before.createdAt } } : {}) },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { createdAt: true },
          });
          await tx.threadTurn.update({
            where: { projectId: p.id },
            data: { side: otherSide(last.fromSide), since: first?.createdAt ?? last.createdAt, latestItemId: last.id, remindedAt: null, escalatedAt: null },
          });
        }
      }
    }
  });
  for (const a of after) await a();
  return getProject(actor, tree, p.id, { peek: true });
};

export const NOT_IN_TODO = 'This order has already started.';

/**
 * T-338 / ADR 0072: Start work moves an order from To do to In progress (with Daily log off it is the only way besides
 * the first post). The order's assignee, a helper on the project, or the Lead of its team (as for posting).
 */
export const startWork = async (actor: Actor, tree: OrgTree, orderId: string, now: Date = new Date()) => {
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { projectId: true } });
  if (!o) throw new AppError(404, 'Order not found');
  const p = await loadProject(workScope(actor, tree), o.projectId, { noTeam: true });
  const side = requireSide(actor, tree, p);
  if (side !== 'OPERATION') throw new AppError(403, 'Only Operation can start work on an order.');
  await orderForPost(actor, tree, p.id, side, orderId);
  const byName = (await prisma.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
  const changed = await prisma.$transaction((tx) => setOpsStage(tx, { orderId, to: 'IN_PROGRESS', actorId: actor.id, byName, at: now, onlyFrom: ['TODO'] }));
  if (!changed) throw new AppError(409, NOT_IN_TODO);
  await changed.publish();
  await announceWorkChange(tree, p, actor.id, ['OPERATION']);
  return { orderId, stage: 'IN_PROGRESS' as const, message: 'Work started.' };
};

export { NOT_FOUND };
