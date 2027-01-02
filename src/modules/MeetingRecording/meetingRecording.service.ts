import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { canSeeProject, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { presignDownload } from '../../lib/storage';
import { AI_DRAFT_LABEL, startAiRun } from '../Ai/ai.service';
import { dhakaDayStart } from '../Ai/ai.settings';
import { MEETING_RECORDING, readRecordingResult, taskOrderOf, taskOrderSelect } from '../Ai/features/meetingRecording';
import { MEETING_SUMMARY } from '../Ai/features/meetingSummary';
import { reasonOf, readStoredSummary, type SummaryReason } from '../Ai/features/meetingSummary.utils';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { REF_PROFILE_SELECT, refOf } from '../Project/project.service';
import { projectEventPeople } from '../Work/work.notify';
import { canSetRecordingLink, workScope } from '../Work/work.access';
import { MEETING_LINK_MAX } from '../Work/work.constant';
import { deniedProject } from '../Work/work.holding';

// T-316 / ADR 0063, changed by ADR 0092: a project meeting's recording is a link the Sales team adds. Uploads have
// stopped (the routes answer 410); an older upload and its AI result (transcript, 5-line summary, action items) stay
// readable by anyone who can see the project. Action items are tasks for each member of the order, who ticks off their own.
// A past meeting with no link and no older upload gets one morning reminder (Asia/Dhaka) to its Sales side.

const MEETING_NOT_FOUND = 'Meeting not found';
const TASK_NOT_FOUND = 'Task not found';
const DAY = 24 * 60 * 60 * 1000;
/** How far back the morning reminder looks, so old meetings are not all reminded at once. */
export const REMINDER_LOOKBACK_DAYS = 7;

/** ADR 0092: `link` up to a little over 500 so a too-long link gets the plain message from the service. */
export const recordingLinkSchema = z.object({ link: z.string().max(2000) }).strict();
export const taskDoneSchema = z.object({ done: z.boolean() }).strict();

const projectRefSelect = {
  teamId: true,
  salesPersonId: true,
  profile: REF_PROFILE_SELECT,
  assignees: { select: { userId: true } },
  extraTeams: { select: { teamId: true } }, // ADR 0142
} satisfies Prisma.ProjectSelect;

/** A project meeting the caller can see (404 otherwise, so a stranger learns nothing). */
const visibleMeeting = async (actor: Actor, tree: OrgTree, meetingId: string) => {
  if (!z.string().uuid().safeParse(meetingId).success) throw new AppError(404, MEETING_NOT_FOUND);
  const m = await prisma.updateMeeting.findUnique({
    where: { id: meetingId },
    select: { id: true, projectId: true, scheduledAt: true, cancelledAt: true, project: { select: projectRefSelect } },
  });
  if (!m || !m.projectId || !m.project || !canSeeProject(actor, tree, refOf(m.project))) throw await deniedProject(actor, tree, m?.projectId, MEETING_NOT_FOUND);
  return { ...m, projectId: m.projectId, project: m.project };
};

const LINK_ERROR = 'Paste the full recording link, starting with https://';
const HTTPS_LINK = /^https:\/\/[^\s/?#]+\.[^\s]*$/i;

/** ADR 0092: a recording link, https:// only, at most 500 characters (the ADR 0061 meeting link rule). Null when empty. */
export const recordingLinkOf = (raw: string): string | null => {
  const link = stripTags(raw).trim();
  if (!link) return null;
  if (link.length > MEETING_LINK_MAX || !HTTPS_LINK.test(link)) throw new AppError(400, LINK_ERROR);
  return link;
};

/** PUT /work/meetings/:id/recording-link: Sales (or Super Admin) sets, replaces or (empty link) clears the link. */
export const setRecordingLink = async (actor: Actor, tree: OrgTree, meetingId: string, raw: string, now: Date = new Date()) => {
  const m = await visibleMeeting(actor, tree, meetingId);
  if (!canSetRecordingLink(actor, workScope(actor, tree), { salesTeamId: m.project.profile?.salesTeamId ?? null })) {
    throw new AppError(403, 'Only the Sales team can add the recording link');
  }
  const link = recordingLinkOf(raw);
  const row = await prisma.updateMeeting.update({
    where: { id: m.id },
    data: link ? { recordingLink: link, recordingLinkById: actor.id, recordingLinkAt: now } : { recordingLink: null, recordingLinkById: null, recordingLinkAt: null },
    select: { id: true, recordingLink: true, recordingLinkAt: true, recordingLinkBy: { select: { id: true, fullName: true } } },
  });
  return { meetingId: row.id, recordingLink: row.recordingLink, recordingLinkAt: row.recordingLinkAt, recordingLinkBy: row.recordingLinkBy };
};

const recordingView = async (meetingId: string) => {
  const r = await prisma.meetingRecording.findUnique({
    where: { meetingId },
    select: { key: true, contentType: true, size: true, createdAt: true, updatedAt: true, uploadedBy: { select: { id: true, fullName: true } } },
  });
  // ADR 0092: an upload from before links stays readable through a short-lived download address.
  return r ? { contentType: r.contentType, size: r.size, uploadedAt: r.updatedAt, uploadedBy: r.uploadedBy, url: await presignDownload(r.key) } : null;
};

/**
 * GET /work/meetings/:id/recording: the recording link, an older upload (read-only), the latest AI result and the
 * tasks, for anyone who can see the project.
 */
export const getRecording = async (actor: Actor, tree: OrgTree, meetingId: string) => {
  const m = await visibleMeeting(actor, tree, meetingId);
  const [recording, results, tasks, target, linkRow] = await Promise.all([
    recordingView(m.id),
    prisma.aiResult.findMany({
      where: { feature: MEETING_RECORDING, projectId: m.projectId, input: { path: ['meetingId'], equals: m.id } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, status: true, text: true, createdAt: true },
    }),
    prisma.meetingTask.findMany({
      where: { meetingId: m.id },
      orderBy: { position: 'asc' },
      select: { id: true, text: true, doneAt: true, assignee: { select: { id: true, fullName: true } } },
    }),
    prisma.updateMeeting.findUnique({
      where: { id: m.id },
      select: { order: { select: taskOrderSelect }, project: { select: { currentOrder: { select: taskOrderSelect } } } },
    }),
    prisma.updateMeeting.findUnique({
      where: { id: m.id },
      select: { recordingLink: true, recordingLinkAt: true, recordingLinkBy: { select: { id: true, fullName: true } } },
    }),
  ]);
  const ok = results.find((r) => r.status === 'OK');
  const latest = results[0];
  const parsed = ok ? readRecordingResult(ok.text) : null;
  const writing = !!latest && latest.status === 'PENDING';
  // ADR 0155: each member of the order has the action items as tasks of their own; `assignee` is the first of them.
  const fromTasks = [...new Set(tasks.map((t) => t.assignee.id))];
  const assigneeIds = fromTasks.length ? fromTasks : ((target ? taskOrderOf(target)?.assigneeIds : undefined) ?? []);
  const users = assigneeIds.length ? await prisma.user.findMany({ where: { id: { in: assigneeIds } }, select: { id: true, fullName: true } }) : [];
  const assignees = assigneeIds.flatMap((id) => users.filter((u) => u.id === id));
  const assignee = assignees[0] ?? null;
  return {
    meetingId: m.id,
    recordingLink: linkRow?.recordingLink ?? null,
    recordingLinkAt: linkRow?.recordingLinkAt ?? null,
    recordingLinkBy: linkRow?.recordingLinkBy ?? null,
    canSetRecordingLink: canSetRecordingLink(actor, workScope(actor, tree), { salesTeamId: m.project.profile?.salesTeamId ?? null }),
    recording,
    writing,
    lastStatus: latest?.status ?? null,
    result: ok && parsed ? { resultId: ok.id, label: AI_DRAFT_LABEL, createdAt: ok.createdAt, ...parsed } : null,
    assignee,
    assignees,
    tasks: tasks.map((t) => ({ id: t.id, text: t.text, done: !!t.doneAt, doneAt: t.doneAt, assignee: t.assignee })),
  };
};

export type SummaryStatus = 'NONE' | 'PENDING' | 'OK' | 'FAILED';

/** The summary state from the meeting's results, newest first. A queued AI-busy retry reads as FAILED + retrying. */
export const summaryStateOf = (results: { status: string; text: string | null; input: unknown }[]): { status: SummaryStatus; reason: SummaryReason | null; retrying: boolean } => {
  const latest = results[0];
  if (!latest) return { status: 'NONE', reason: null, retrying: false };
  if (latest.status === 'PENDING') {
    const attempt = (latest.input as { attempt?: unknown } | null)?.attempt;
    return typeof attempt === 'number' && attempt > 0 ? { status: 'FAILED', reason: 'AI_BUSY', retrying: true } : { status: 'PENDING', reason: null, retrying: false };
  }
  if (latest.status === 'OK') return { status: 'OK', reason: null, retrying: false };
  return { status: 'FAILED', reason: latest.status === 'FAILED' ? reasonOf(latest.text) : 'FAILED', retrying: false };
};

/**
 * GET /work/meetings/:id/summary (ADR 0141): the meeting summary state and the latest OK summary (kept while a new
 * run is queued), for anyone who can see the project. A failure gives only its reason code.
 */
export const getMeetingSummary = async (actor: Actor, tree: OrgTree, meetingId: string) => {
  const m = await visibleMeeting(actor, tree, meetingId);
  const [row, results] = await Promise.all([
    prisma.updateMeeting.findUnique({
      where: { id: m.id },
      select: { recordingLink: true, recordingLinkBy: { select: { id: true, fullName: true } }, project: { select: { clientUserId: true } } },
    }),
    prisma.aiResult.findMany({
      where: { feature: MEETING_SUMMARY, projectId: m.projectId, input: { path: ['meetingId'], equals: m.id } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, status: true, text: true, input: true, createdAt: true },
    }),
  ]);
  const state = summaryStateOf(results);
  const ok = results.find((r) => r.status === 'OK');
  const stored = ok ? readStoredSummary(ok.text) : null;
  const canSet = canSetRecordingLink(actor, workScope(actor, tree), { salesTeamId: m.project.profile?.salesTeamId ?? null });
  const recordingLink = row?.recordingLink ?? null;
  return {
    meetingId: m.id,
    status: state.status,
    reason: state.reason,
    retrying: state.retrying,
    canSummarise: canSet && !!recordingLink && !m.cancelledAt && state.status !== 'PENDING' && !state.retrying,
    recordingLink,
    recordingLinkBy: recordingLink ? (row?.recordingLinkBy ?? null) : null,
    meeting: { scheduledAt: m.scheduledAt, durationMin: stored?.durationMin ?? null, client: row?.project?.clientUserId ?? '' },
    summary: ok && stored ? { resultId: ok.id, createdAt: ok.createdAt, text: stored.summary, redFlags: stored.redFlags, notFlagged: stored.notFlagged } : null,
  };
};

/**
 * POST /work/meetings/:id/summary (ADR 0141): queue a run (start, Retry, Summarise again). Only the ADR 0092
 * recording-link people; 400 without a link, 409 while one is queued. The AI rate limit and gate apply.
 */
export const startMeetingSummary = async (actor: Actor, tree: OrgTree, meetingId: string) => {
  const m = await visibleMeeting(actor, tree, meetingId);
  if (!canSetRecordingLink(actor, workScope(actor, tree), { salesTeamId: m.project.profile?.salesTeamId ?? null })) {
    throw new AppError(403, 'Only the Sales team can start the meeting summary');
  }
  if (m.cancelledAt) throw new AppError(400, 'This meeting was cancelled.');
  const row = await prisma.updateMeeting.findUnique({ where: { id: m.id }, select: { recordingLink: true } });
  if (!row?.recordingLink) throw new AppError(400, 'Add the Zoom recording link first.');
  const pending = await prisma.aiResult.count({ where: { feature: MEETING_SUMMARY, projectId: m.projectId, status: 'PENDING', input: { path: ['meetingId'], equals: m.id } } });
  if (pending > 0) throw new AppError(409, 'The summary is already being written.');
  await startAiRun(actor, tree, { feature: MEETING_SUMMARY, projectId: m.projectId, input: { meetingId: m.id } });
  return getMeetingSummary(actor, tree, m.id);
};

/** GET /work/meeting-tasks: the caller's meeting tasks, open first, on projects the caller can still see. */
export const myMeetingTasks = async (actor: Actor, tree: OrgTree) => {
  const rows = await prisma.meetingTask.findMany({
    where: { assigneeId: actor.id },
    orderBy: [{ doneAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }, { position: 'asc' }],
    take: 200,
    select: {
      id: true,
      text: true,
      doneAt: true,
      createdAt: true,
      orderId: true,
      meeting: { select: { id: true, scheduledAt: true, project: { select: { id: true, name: true, clientUserId: true, ...projectRefSelect } } } },
    },
  });
  return rows
    .filter((t) => t.meeting.project && canSeeProject(actor, tree, refOf(t.meeting.project)))
    .map((t) => ({
      id: t.id,
      text: t.text,
      done: !!t.doneAt,
      doneAt: t.doneAt,
      createdAt: t.createdAt,
      orderId: t.orderId,
      meeting: { id: t.meeting.id, scheduledAt: t.meeting.scheduledAt },
      project: { id: t.meeting.project!.id, name: t.meeting.project!.name, client: t.meeting.project!.clientUserId },
    }));
};

/** PATCH /work/meeting-tasks/:id: only the assignee ticks a task; anyone else gets 404. */
export const setMeetingTaskDone = async (actor: Actor, taskId: string, done: boolean, now: Date = new Date()) => {
  if (!z.string().uuid().safeParse(taskId).success) throw new AppError(404, TASK_NOT_FOUND);
  const t = await prisma.meetingTask.findUnique({ where: { id: taskId }, select: { id: true, assigneeId: true } });
  if (!t || t.assigneeId !== actor.id || !isWriter(actor)) throw new AppError(404, TASK_NOT_FOUND);
  const row = await prisma.meetingTask.update({ where: { id: t.id }, data: { doneAt: done ? now : null }, select: { id: true, text: true, doneAt: true } });
  return { id: row.id, text: row.text, done: !!row.doneAt, doneAt: row.doneAt };
};

const dayText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short' });

/**
 * Morning job: a project meeting from the last 7 days (before today, Asia/Dhaka) that is not cancelled and has no
 * recording link and no older upload reminds the project's Sales side (the Sales team's leaders and the profile's
 * current holder, ADR 0092), once. `recordingReminderAt` is set in the same transaction as the notice, so a second
 * run sends nothing.
 */
export const sendMissingRecordingReminders = async (now: Date = new Date()): Promise<number> => {
  const today = dhakaDayStart(now);
  const yesterday = new Date(today.getTime() - DAY);
  const due = await prisma.updateMeeting.findMany({
    where: {
      projectId: { not: null },
      cancelledAt: null,
      recordingReminderAt: null,
      recording: { is: null },
      recordingLink: null,
      scheduledAt: { gte: new Date(today.getTime() - REMINDER_LOOKBACK_DAYS * DAY), lt: today },
    },
    select: {
      id: true,
      scheduledAt: true,
      projectId: true,
      project: { select: { id: true, name: true, orderNumber: true, clientUserId: true, teamId: true, profileId: true, profile: { select: { salesTeamId: true } } } },
    },
    orderBy: { scheduledAt: 'asc' },
    take: 500,
  });
  let sent = 0;
  const tree = due.length ? await getOrgTree() : null;
  for (const m of due) {
    if (!m.project || !m.projectId) continue;
    const client = m.project.clientUserId;
    const which = m.scheduledAt.getTime() >= yesterday.getTime() ? "yesterday's meeting" : `the meeting on ${dayText.format(m.scheduledAt)}`;
    const text = `No recording yet for ${which} on ${client}`;
    const project = m.project;
    const publish = await prisma.$transaction(async (tx) => {
      const { count } = await tx.updateMeeting.updateMany({ where: { id: m.id, recordingReminderAt: null }, data: { recordingReminderAt: now } });
      if (count !== 1) return null;
      const recipients = await projectEventPeople(tx, tree!, project, ['SALES']);
      if (recipients.length === 0) return null;
      const n = await notify(
        tx,
        recipients,
        NOTIFICATION_TYPE.MEETING_RECORDING_MISSING,
        { projectId: m.projectId, meetingId: m.id, scheduledAt: m.scheduledAt.toISOString(), text, projectName: m.project!.name, clientName: client, time: now.toISOString() },
        { push: { userIds: recipients, notice: { title: 'Recording missing', body: text, tag: `meeting-recording-${m.id}`, url: `/my-work?project=${m.projectId}`, type: NOTIFICATION_TYPE.MEETING_RECORDING_MISSING } } },
      );
      return n.publish;
    });
    if (!publish) continue;
    sent += 1;
    try {
      await publish();
    } catch (err) {
      console.error('Sending the missing recording reminder failed', m.id, (err as Error).name);
    }
  }
  return sent;
};
