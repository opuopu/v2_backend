import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { ancestorsOf, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { postSystemMessage } from '../Message/systemMessage';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { pushNotice } from '../Push/push.deliver';
import { scope } from './updateSheet.service';
import type { MeetingChangeBody, MeetingCreateBody } from './updateSheet.validation';

// ADR 0031: a client meeting on an update thread. Anyone in the thread's scope (Sales or Operation, not a
// Viewer) schedules, moves or cancels it. The Manager of the thread's Operation team (the Head or Deputy of
// its service line; the Operation department Head when there is none) and the person who scheduled it are
// told, and reminded once 30 minutes before. Chat and push problems never fail the change.

const NOT_FOUND = 'Update sheet entry not found';
const MEETING_NOT_FOUND = 'Meeting not found';
export const REMINDER_MS = 30 * 60 * 1000;
const MEETINGS_URL = '/my-work?tab=meetings';

const threadSelect = {
  id: true,
  clientName: true,
  orderNumber: true,
  teamId: true,
  serviceLineId: true,
  profile: { select: { name: true } },
} as const;
type Thread = Prisma.UpdateSheetEntryGetPayload<{ select: typeof threadSelect }>;

const loadThread = async (actor: Actor, tree: OrgTree, id: string): Promise<Thread> => {
  const row = await prisma.updateSheetEntry.findFirst({ where: { AND: [{ id }, scope(actor, tree)] }, select: threadSelect });
  if (!row) throw new AppError(404, NOT_FOUND);
  return row;
};

/** "Wed 3 Dec, 9:00 PM" in Asia/Dhaka. */
export const dhakaTime = (d: Date): string =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(d)
    .replace(/\b(am|pm)\b/, (m) => m.toUpperCase());

const futureTime = (iso: string, now: Date): Date => {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw new AppError(400, 'Pick a date and time');
  if (t.getTime() <= now.getTime()) throw new AppError(400, 'Pick a time in the future');
  return t;
};

/** The Manager of the thread's Operation team; the Operation department Head when there is none. */
export const meetingManagerIds = async (
  db: Prisma.TransactionClient | typeof prisma,
  tree: OrgTree,
  units: { teamId: string | null; serviceLineId: string | null },
): Promise<string[]> => {
  const anchor = units.teamId ?? units.serviceLineId;
  const chain = anchor && tree.has(anchor) ? ancestorsOf(tree, anchor) : [];
  const line = chain.find((u) => u.type === 'SERVICE_LINE');
  const active = { accountStatus: 'ACTIVE' as const, deletedAt: null };
  if (line) {
    const rows = await db.membership.findMany({
      where: { unitId: line.id, position: { in: ['HEAD', 'DEPUTY'] }, user: active },
      select: { userId: true },
    });
    if (rows.length) return [...new Set(rows.map((r) => r.userId))];
  }
  const dept =
    chain.find((u) => u.type === 'DEPARTMENT') ?? [...tree.values()].find((u) => u.type === 'DEPARTMENT' && u.departmentKind === 'OPERATION');
  if (!dept) return [];
  const heads = await db.membership.findMany({ where: { unitId: dept.id, position: 'HEAD', user: active }, select: { userId: true } });
  return [...new Set(heads.map((r) => r.userId))];
};

const meetingSelect = {
  id: true,
  updateId: true,
  scheduledAt: true,
  note: true,
  cancelledAt: true,
  createdAt: true,
  createdBy: { select: { id: true, fullName: true } },
} as const;
type MeetingRow = Prisma.UpdateMeetingGetPayload<{ select: typeof meetingSelect }>;

const meetingView = (m: MeetingRow) => ({
  id: m.id,
  updateId: m.updateId,
  scheduledAt: m.scheduledAt,
  note: m.note,
  cancelledAt: m.cancelledAt,
  createdAt: m.createdAt,
  createdBy: m.createdBy,
});

type Told = { type: NotificationType; recipients: string[]; thread: Thread; meetingId: string; when: Date; byId: string };

/** Stored notification inside the caller's transaction; returns what to run after commit. */
const tell = async (tx: Prisma.TransactionClient, t: Told) => {
  const payload = {
    updateSheetId: t.thread.id,
    meetingId: t.meetingId,
    clientName: t.thread.clientName,
    orderNumber: t.thread.orderNumber,
    profileName: t.thread.profile.name,
    scheduledAt: t.when.toISOString(),
    byId: t.byId,
  };
  return notify(tx, t.recipients, t.type, payload);
};

const PUSH_TITLE: Record<string, string> = {
  [NOTIFICATION_TYPE.MEETING_SCHEDULED]: 'Meeting scheduled',
  [NOTIFICATION_TYPE.MEETING_CHANGED]: 'Meeting moved',
  [NOTIFICATION_TYPE.MEETING_CANCELLED]: 'Meeting cancelled',
  [NOTIFICATION_TYPE.MEETING_REMINDER]: 'Meeting in 30 minutes',
};

const pushFor = (t: Omit<Told, 'byId'>) =>
  pushNotice(t.recipients, {
    title: PUSH_TITLE[t.type] ?? 'Meeting',
    body: `${t.thread.clientName} · ${dhakaTime(t.when)}`,
    tag: `meeting-${t.meetingId}`,
    url: MEETINGS_URL,
  });

/** A normal message in the order's project group, from the person who acted. Never throws. */
const postInGroup = async (thread: Thread, actorId: string, key: string, body: string) => {
  try {
    const group = await prisma.conversation.findFirst({
      where: { type: 'PROJECT', project: { orderNumber: thread.orderNumber } },
      select: { id: true },
    });
    if (!group) return;
    await postSystemMessage({ conversationId: group.id, senderId: actorId, clientId: `upd-meet-${key}`, body, type: 'TEXT' });
  } catch (err) {
    console.error('Posting the meeting in the group failed', thread.id, (err as Error).message);
  }
};

export const scheduleMeeting = async (actor: Actor, tree: OrgTree, id: string, body: MeetingCreateBody, now: Date = new Date()) => {
  if (!isWriter(actor)) throw new AppError(403, 'You are not allowed to do this');
  const thread = await loadThread(actor, tree, id);
  const when = futureTime(body.scheduledAt, now);
  const note = body.note?.trim() || null;
  const managers = await meetingManagerIds(prisma, tree, thread);
  const recipients = managers.filter((r) => r !== actor.id);

  const { row, publish } = await prisma.$transaction(async (tx) => {
    const created = await tx.updateMeeting.create({
      data: { updateId: id, scheduledAt: when, note, createdById: actor.id },
      select: meetingSelect,
    });
    await tx.updateActivity.create({
      data: {
        entryId: id,
        type: 'MEETING_SCHEDULED',
        actorId: actor.id,
        content: note ? `${dhakaTime(when)} · ${note}` : dhakaTime(when),
        meta: { meetingId: created.id, scheduledAt: when.toISOString() },
      },
    });
    const n = await tell(tx, { type: NOTIFICATION_TYPE.MEETING_SCHEDULED, recipients, thread, meetingId: created.id, when, byId: actor.id });
    return { row: created, publish: n.publish };
  });
  await publish();
  await pushFor({ type: NOTIFICATION_TYPE.MEETING_SCHEDULED, recipients, thread, meetingId: row.id, when });
  await postInGroup(thread, actor.id, `${row.id}-new`, `Meeting scheduled: ${dhakaTime(when)}${note ? ` · ${note}` : ''}`);
  return meetingView(row);
};

export const changeMeeting = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  meetingId: string,
  body: MeetingChangeBody,
  now: Date = new Date(),
) => {
  if (!isWriter(actor)) throw new AppError(403, 'You are not allowed to do this');
  const thread = await loadThread(actor, tree, id);
  const current = await prisma.updateMeeting.findFirst({
    where: { id: meetingId, updateId: id },
    select: { id: true, scheduledAt: true, note: true, cancelledAt: true, createdById: true, updatedAt: true },
  });
  if (!current) throw new AppError(404, MEETING_NOT_FOUND);
  if (current.cancelledAt) throw new AppError(409, 'This meeting is already cancelled');

  const cancel = 'cancel' in body;
  const when = cancel ? current.scheduledAt : futureTime(body.scheduledAt, now);
  const note = cancel ? current.note : body.note !== undefined ? body.note.trim() || null : current.note;
  const type = cancel ? NOTIFICATION_TYPE.MEETING_CANCELLED : NOTIFICATION_TYPE.MEETING_CHANGED;
  const managers = await meetingManagerIds(prisma, tree, thread);
  const recipients = [...new Set([...managers, current.createdById])].filter((r) => r !== actor.id);

  const { row, publish } = await prisma.$transaction(async (tx) => {
    // Guarded on the version read above, so two people changing it at once cannot both win.
    const { count } = await tx.updateMeeting.updateMany({
      where: { id: meetingId, cancelledAt: null, updatedAt: current.updatedAt },
      data: cancel ? { cancelledAt: now } : { scheduledAt: when, note, reminderSentAt: null },
    });
    if (count !== 1) throw new AppError(409, 'Someone else just changed this meeting. Reload it.');
    await tx.updateActivity.create({
      data: {
        entryId: id,
        type: cancel ? 'MEETING_CANCELLED' : 'MEETING_CHANGED',
        actorId: actor.id,
        content: dhakaTime(when),
        meta: { meetingId, scheduledAt: when.toISOString(), previous: current.scheduledAt.toISOString() },
      },
    });
    const n = await tell(tx, { type, recipients, thread, meetingId, when, byId: actor.id });
    const updated = await tx.updateMeeting.findUniqueOrThrow({ where: { id: meetingId }, select: meetingSelect });
    return { row: updated, publish: n.publish };
  });
  await publish();
  await pushFor({ type, recipients, thread, meetingId, when });
  const key = `${meetingId}-${now.getTime()}`;
  await postInGroup(thread, actor.id, key, cancel ? `Meeting cancelled: ${dhakaTime(when)}` : `Meeting moved to ${dhakaTime(when)}`);
  return meetingView(row);
};

/**
 * The Meetings tab: upcoming meetings on threads the caller can see, soonest first. With `updateId`, every
 * meeting of that one thread (cancelled and past ones too), for its history.
 */
export const listMeetings = async (actor: Actor, tree: OrgTree, q: { updateId?: string }, now: Date = new Date()) => {
  const inScope = { update: scope(actor, tree) };
  const where: Prisma.UpdateMeetingWhereInput = q.updateId
    ? { AND: [inScope, { updateId: q.updateId }] }
    : { AND: [inScope, { cancelledAt: null, scheduledAt: { gte: now } }] };
  const rows = await prisma.updateMeeting.findMany({
    where,
    orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
    take: 200,
    select: {
      ...meetingSelect,
      update: { select: { clientName: true, orderNumber: true, profile: { select: { id: true, name: true } } } },
    },
  });
  return rows.map((m) => ({
    ...meetingView(m),
    clientName: m.update.clientName,
    orderNumber: m.update.orderNumber,
    profile: m.update.profile,
  }));
};

/**
 * Worker job, every minute: meetings starting within 30 minutes that are not cancelled and not yet reminded.
 * `reminderSentAt` is set by a guarded write first, so two workers never remind twice.
 */
export const sendMeetingReminders = async (now: Date = new Date()): Promise<number> => {
  const due = await prisma.updateMeeting.findMany({
    where: { cancelledAt: null, reminderSentAt: null, scheduledAt: { gt: now, lte: new Date(now.getTime() + REMINDER_MS) } },
    select: { id: true, scheduledAt: true, createdById: true, update: { select: threadSelect } },
    take: 500,
  });
  if (due.length === 0) return 0;
  const tree = await getOrgTree();
  let sent = 0;
  for (const m of due) {
    const recipients = [...new Set([...(await meetingManagerIds(prisma, tree, m.update)), m.createdById])];
    const publish = await prisma.$transaction(async (tx) => {
      const { count } = await tx.updateMeeting.updateMany({ where: { id: m.id, reminderSentAt: null, cancelledAt: null }, data: { reminderSentAt: now } });
      if (count !== 1) return null;
      const n = await tell(tx, {
        type: NOTIFICATION_TYPE.MEETING_REMINDER,
        recipients,
        thread: m.update,
        meetingId: m.id,
        when: m.scheduledAt,
        byId: m.createdById,
      });
      return n.publish;
    });
    if (!publish) continue;
    sent += 1;
    await publish();
    await pushFor({ type: NOTIFICATION_TYPE.MEETING_REMINDER, recipients, thread: m.update, meetingId: m.id, when: m.scheduledAt });
  }
  return sent;
};
