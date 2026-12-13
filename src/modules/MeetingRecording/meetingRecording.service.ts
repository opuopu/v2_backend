import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { canSeeProject, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { headObject, presignUpload, UPLOAD_URL_TTL_SECONDS } from '../../lib/storage';
import { features } from '../../config/features';
import { AI_DRAFT_LABEL, startAiRun } from '../Ai/ai.service';
import { dhakaDayStart } from '../Ai/ai.settings';
import {
  isRecordingType,
  MEETING_RECORDING,
  readRecordingResult,
  RECORDING_MAX_BYTES,
  RECORDING_TYPES,
  taskOrderOf,
} from '../Ai/features/meetingRecording';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { REF_PROFILE_SELECT, refOf } from '../Project/project.service';
import { deniedProject } from '../Work/work.holding';

// T-316 / ADR 0063: a recording for a project meeting. Presigned PUT (audio only, 14 MB), then "attach" checks the
// stored object and queues the AI run; the result (transcript, 5-line summary, action items) is read back here by
// anyone who can see the project. Action items are tasks for the order's assignee, who ticks them off.
// A past meeting with no recording gets one morning reminder (Asia/Dhaka), marked on the meeting row.

const MEETING_NOT_FOUND = 'Meeting not found';
const TASK_NOT_FOUND = 'Task not found';
const PREFIX = 'meeting-recording';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY_RE = new RegExp(`^${PREFIX}/(${UUID})/(${UUID})/${UUID}\\.(mp3|m4a|wav|ogg|webm)$`);
const DAY = 24 * 60 * 60 * 1000;
/** How far back the morning reminder looks, so old meetings are not all reminded at once. */
export const REMINDER_LOOKBACK_DAYS = 7;

export const uploadUrlSchema = z
  .object({ contentType: z.string().min(1).max(100), size: z.number().int().positive() })
  .strict();
export const attachSchema = z.object({ key: z.string().min(1).max(300) }).strict();
export const taskDoneSchema = z.object({ done: z.boolean() }).strict();

/** `meeting-recording/<projectId>/<meetingId>/<uuid>.<ext>`: the key names the one meeting it belongs to. */
export const recordingKey = (projectId: string, meetingId: string, contentType: keyof typeof RECORDING_TYPES) =>
  `${PREFIX}/${projectId}/${meetingId}/${randomUUID()}.${RECORDING_TYPES[contentType]}`;
export const isRecordingKeyFor = (key: string, projectId: string, meetingId: string): boolean => {
  const m = KEY_RE.exec(key);
  return !!m && m[1] === projectId && m[2] === meetingId;
};

const projectRefSelect = {
  teamId: true,
  salesPersonId: true,
  profile: REF_PROFILE_SELECT,
  assignees: { select: { userId: true } },
} satisfies Prisma.ProjectSelect;

/** A project meeting the caller can see (404 otherwise, so a stranger learns nothing). */
const visibleMeeting = async (actor: Actor, tree: OrgTree, meetingId: string) => {
  if (!z.string().uuid().safeParse(meetingId).success) throw new AppError(404, MEETING_NOT_FOUND);
  const m = await prisma.updateMeeting.findUnique({
    where: { id: meetingId },
    select: { id: true, projectId: true, scheduledAt: true, cancelledAt: true, project: { select: projectRefSelect } },
  });
  if (!m || !m.projectId || !m.project || !canSeeProject(actor, tree, refOf(m.project))) throw await deniedProject(actor, tree, m?.projectId, MEETING_NOT_FOUND);
  return { ...m, projectId: m.projectId };
};

const uploadable = async (actor: Actor, tree: OrgTree, meetingId: string, now: Date) => {
  const m = await visibleMeeting(actor, tree, meetingId);
  if (!isWriter(actor)) throw new AppError(403, 'You are not allowed to do this');
  if (m.cancelledAt) throw new AppError(409, 'This meeting was cancelled');
  if (m.scheduledAt.getTime() > now.getTime()) throw new AppError(400, 'Add the recording after the meeting');
  return m;
};

const TYPE_ERROR = 'Only MP3, M4A, WAV, OGG or WebM audio is allowed';
const SIZE_ERROR = 'The recording must be 14 MB or smaller';

/** POST /work/meetings/:id/recording/upload-url */
export const createRecordingUpload = async (actor: Actor, tree: OrgTree, meetingId: string, body: z.infer<typeof uploadUrlSchema>, now: Date = new Date()) => {
  const m = await uploadable(actor, tree, meetingId, now);
  if (!isRecordingType(body.contentType)) throw new AppError(400, TYPE_ERROR);
  if (body.size > RECORDING_MAX_BYTES) throw new AppError(400, SIZE_ERROR);
  const key = recordingKey(m.projectId, m.id, body.contentType);
  const url = await presignUpload(key, body.contentType, body.size);
  return { url, key, method: 'PUT', headers: { 'Content-Type': body.contentType }, expiresIn: UPLOAD_URL_TTL_SECONDS, maxBytes: RECORDING_MAX_BYTES };
};

/**
 * POST /work/meetings/:id/recording: the uploaded object is checked (key, type, size), saved as the meeting's one
 * recording (a new upload replaces it) and the AI run is queued. When AI is off or paused the recording is still
 * saved and `message` says why no run started.
 */
export const attachRecording = async (actor: Actor, tree: OrgTree, meetingId: string, body: z.infer<typeof attachSchema>, now: Date = new Date()) => {
  const m = await uploadable(actor, tree, meetingId, now);
  if (!isRecordingKeyFor(body.key, m.projectId, m.id)) throw new AppError(400, 'This upload does not belong to this meeting');
  const stored = await headObject(body.key);
  if (!stored) throw new AppError(400, 'The recording was not uploaded');
  const contentType = (stored.contentType ?? '').split(';')[0].trim().toLowerCase();
  if (!isRecordingType(contentType)) throw new AppError(400, TYPE_ERROR);
  if (stored.size <= 0 || stored.size > RECORDING_MAX_BYTES) throw new AppError(400, SIZE_ERROR);
  const data = { key: body.key, contentType, size: stored.size, uploadedById: actor.id };
  await prisma.meetingRecording.upsert({ where: { meetingId: m.id }, create: { meetingId: m.id, ...data }, update: data });
  let run: { resultId: string | null; message: string | null } = { resultId: null, message: null };
  // T-337: while FEATURE_AI is off the recording is kept and no AI run is started.
  if (features.ai) {
    try {
      const started = await startAiRun(actor, tree, { feature: MEETING_RECORDING, projectId: m.projectId, input: { meetingId: m.id } });
      run = { resultId: started.resultId, message: null };
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      run = { resultId: null, message: err.message };
    }
  }
  return { meetingId: m.id, ...run, recording: await recordingView(m.id) };
};

const recordingView = async (meetingId: string) => {
  const r = await prisma.meetingRecording.findUnique({
    where: { meetingId },
    select: { contentType: true, size: true, createdAt: true, updatedAt: true, uploadedBy: { select: { id: true, fullName: true } } },
  });
  return r ? { contentType: r.contentType, size: r.size, uploadedAt: r.updatedAt, uploadedBy: r.uploadedBy } : null;
};

/** GET /work/meetings/:id/recording: the recording, the latest AI result and the tasks, for anyone who can see the project. */
export const getRecording = async (actor: Actor, tree: OrgTree, meetingId: string) => {
  const m = await visibleMeeting(actor, tree, meetingId);
  const [recording, results, tasks, target] = await Promise.all([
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
      select: { order: { select: { id: true, assigneeId: true } }, project: { select: { currentOrder: { select: { id: true, assigneeId: true } } } } },
    }),
  ]);
  const ok = results.find((r) => r.status === 'OK');
  const latest = results[0];
  const parsed = ok ? readRecordingResult(ok.text) : null;
  const writing = !!latest && latest.status === 'PENDING';
  const assigneeId = tasks[0]?.assignee.id ?? (target ? taskOrderOf(target)?.assigneeId : undefined);
  const assignee = assigneeId ? await prisma.user.findUnique({ where: { id: assigneeId }, select: { id: true, fullName: true } }) : null;
  return {
    meetingId: m.id,
    recording,
    writing,
    lastStatus: latest?.status ?? null,
    result: ok && parsed ? { resultId: ok.id, label: AI_DRAFT_LABEL, createdAt: ok.createdAt, ...parsed } : null,
    assignee,
    tasks: tasks.map((t) => ({ id: t.id, text: t.text, done: !!t.doneAt, doneAt: t.doneAt, assignee: t.assignee })),
  };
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
 * recording reminds the person who scheduled it and the order's assignee, once. `recordingReminderAt` is set in
 * the same transaction as the notice, so a second run sends nothing.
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
      scheduledAt: { gte: new Date(today.getTime() - REMINDER_LOOKBACK_DAYS * DAY), lt: today },
    },
    select: {
      id: true,
      scheduledAt: true,
      createdById: true,
      projectId: true,
      order: { select: { id: true, assigneeId: true } },
      project: { select: { name: true, clientUserId: true, currentOrder: { select: { id: true, assigneeId: true } } } },
    },
    orderBy: { scheduledAt: 'asc' },
    take: 500,
  });
  let sent = 0;
  for (const m of due) {
    if (!m.project || !m.projectId) continue;
    const client = m.project.clientUserId;
    const which = m.scheduledAt.getTime() >= yesterday.getTime() ? "yesterday's meeting" : `the meeting on ${dayText.format(m.scheduledAt)}`;
    const text = `No recording yet for ${which} on ${client}`;
    const recipients = [...new Set([m.createdById, taskOrderOf(m)?.assigneeId].filter((id): id is string => !!id))];
    const publish = await prisma.$transaction(async (tx) => {
      const { count } = await tx.updateMeeting.updateMany({ where: { id: m.id, recordingReminderAt: null }, data: { recordingReminderAt: now } });
      if (count !== 1) return null;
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
