import { z } from 'zod';
import type { Prisma } from '../../../../generated/prisma/client';
import { isWriter } from '../../../authz/rules';
import { prisma } from '../../../lib/prisma';
import { getObjectBytes } from '../../../lib/storage';
import { registerAiFeature, type AiBuildContext } from '../ai.registry';

// T-316 / ADR 0063 §9 item 6, spec Part 8: a project meeting's recording becomes a transcript, a 5-line summary and
// action items. The audio is read from S3 inside the worker job and sent as inline data; its bytes are never stored
// or logged. The model answers in JSON; `finish` checks it and turns the action items into tasks for each member
// of the order, once per meeting (a second run adds none). The transcript lives only in ai_results (never ai_calls, never logs).

export const MEETING_RECORDING = 'meetingRecording';
/** Gemini takes inline data up to about 20 MB per request, so the recording is capped below that. */
export const RECORDING_MAX_BYTES = 14 * 1024 * 1024;
/** Allowed upload types and the file ending used in the key. */
export const RECORDING_TYPES = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
} as const;
export type RecordingType = keyof typeof RECORDING_TYPES;
export const isRecordingType = (t: string): t is RecordingType => Object.prototype.hasOwnProperty.call(RECORDING_TYPES, t);

/** The type sent to Gemini: one plain name per format. */
const GEMINI_TYPE: Record<string, string> = { mp3: 'audio/mp3', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', webm: 'audio/webm' };

type AudioExt = (typeof RECORDING_TYPES)[RecordingType];

/** T-318: the audio format from the file's first bytes, so a file that only claims to be audio is never sent. */
export const sniffAudio = (b: Buffer): AudioExt | null => {
  if (b.length >= 3 && b.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'mp3';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'm4a';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') return 'wav';
  if (b.length >= 4 && b.toString('latin1', 0, 4) === 'OggS') return 'ogg';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  return null;
};

const SUMMARY_LINES = 5;
const MAX_ACTION_ITEMS = 15;
const MAX_ITEM_CHARS = 300;
const MAX_TRANSCRIPT_CHARS = 60_000;

const inputSchema = z.object({ meetingId: z.string().uuid() }).strict();
const meetingIdOf = (input: unknown): string | null => {
  const id = (input as { meetingId?: unknown } | null)?.meetingId;
  return typeof id === 'string' ? id : null;
};

export type RecordingResult = { transcript: string; summary: string[]; actionItems: string[] };

const answerSchema = z.object({
  transcript: z.string(),
  summary: z.union([z.array(z.string()), z.string()]),
  actionItems: z.array(z.union([z.string(), z.object({ text: z.string() }).passthrough()])).default([]),
});

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Reads the model's JSON (code fences allowed) into a checked result. Throws when it is not usable. */
export const parseRecordingAnswer = (text: string): RecordingResult => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON in the answer');
  const raw = answerSchema.parse(JSON.parse(text.slice(start, end + 1)));
  const lines = (Array.isArray(raw.summary) ? raw.summary : raw.summary.split(/\r?\n/))
    .map((l) => oneLine(l).replace(/^[-*•\d.)\s]+/, ''))
    .filter(Boolean)
    .slice(0, SUMMARY_LINES);
  const seen = new Set<string>();
  const items = raw.actionItems
    .map((i) => oneLine(typeof i === 'string' ? i : i.text).replace(/^[-*•\d.)\s]+/, '').slice(0, MAX_ITEM_CHARS))
    .filter((i) => i && !seen.has(i.toLowerCase()) && seen.add(i.toLowerCase()))
    .slice(0, MAX_ACTION_ITEMS);
  const transcript = raw.transcript.trim().slice(0, MAX_TRANSCRIPT_CHARS);
  if (!transcript || lines.length === 0) throw new Error('empty transcript or summary');
  return { transcript, summary: lines, actionItems: items };
};

/** The stored text of an OK result, read back. Null when it is not a recording result. */
export const readRecordingResult = (text: string | null): RecordingResult | null => {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as RecordingResult;
    return Array.isArray(v.summary) && Array.isArray(v.actionItems) && typeof v.transcript === 'string' ? v : null;
  } catch {
    return null;
  }
};

/** An order and its members, earliest first (ADR 0155). */
export const taskOrderSelect = {
  id: true,
  assigneeId: true,
  assignees: { orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { userId: true } },
} as const satisfies Prisma.OrderSelect;
type TaskOrder = { id: string; assigneeId: string | null; assignees?: { userId: string }[] };
export type TaskTarget = { orderId: string; assigneeId: string; assigneeIds?: string[] };

const meetingSelect = {
  id: true,
  projectId: true,
  scheduledAt: true,
  note: true,
  cancelledAt: true,
  orderId: true,
  order: { select: taskOrderSelect },
  project: { select: { clientUserId: true, currentOrder: { select: taskOrderSelect } } },
  recording: { select: { key: true, contentType: true, size: true } },
} satisfies Prisma.UpdateMeetingSelect;

const loadMeeting = (db: AiBuildContext['db'], meetingId: string, projectId: string) =>
  db.updateMeeting.findFirst({ where: { id: meetingId, projectId, cancelledAt: null }, select: meetingSelect });

const memberIdsOf = (o: TaskOrder | null | undefined): string[] =>
  o ? [...new Set([...(o.assignees ?? []).map((a) => a.userId), ...(o.assigneeId ? [o.assigneeId] : [])])] : [];

/**
 * The order whose members get the action items: the meeting's order, else the project's current order. ADR 0155:
 * every member, earliest first; `assigneeId` is the first of them.
 */
export const taskOrderOf = (m: { order: TaskOrder | null; project: { currentOrder: TaskOrder | null } | null }): TaskTarget | null => {
  const o = memberIdsOf(m.order).length ? m.order : memberIdsOf(m.project?.currentOrder).length ? m.project!.currentOrder : null;
  if (!o) return null;
  const ids = memberIdsOf(o);
  return { orderId: o.id, assigneeId: ids[0], assigneeIds: ids };
};

/**
 * Turns action items into tasks, once per meeting: every member of the order gets each item as a task of their own
 * (ADR 0155). When the meeting already has tasks nothing is added, and the (meetingId, position) key stops two runs
 * racing. Returns how many were made.
 */
export const createMeetingTasks = async (db: typeof prisma, meetingId: string, target: TaskTarget | null, items: string[]): Promise<number> => {
  if (!target || items.length === 0) return 0;
  if ((await db.meetingTask.count({ where: { meetingId } })) > 0) return 0;
  const members = target.assigneeIds?.length ? target.assigneeIds : [target.assigneeId];
  const { count } = await db.meetingTask.createMany({
    data: members.flatMap((assigneeId, m) => items.map((text, i) => ({ meetingId, orderId: target.orderId, assigneeId, position: m * items.length + i, text }))),
    skipDuplicates: true,
  });
  return count;
};

const when = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });

registerAiFeature({
  name: MEETING_RECORDING,
  needsProject: true,
  inputSchema,
  async canRun(actor, _tree, input, projectId) {
    const meetingId = meetingIdOf(input);
    if (!meetingId || !projectId || !isWriter(actor)) return false;
    const m = await prisma.updateMeeting.findFirst({ where: { id: meetingId, projectId, cancelledAt: null, recording: { isNot: null } }, select: { id: true } });
    return Boolean(m);
  },
  async build(ctx) {
    const meetingId = meetingIdOf(ctx.input);
    if (!meetingId || !ctx.projectId) throw new Error('meeting recording needs a meeting');
    const m = await loadMeeting(ctx.db, meetingId, ctx.projectId);
    if (!m?.recording) throw new Error('no recording');
    const ext = isRecordingType(m.recording.contentType) ? RECORDING_TYPES[m.recording.contentType] : null;
    if (!ext || m.recording.size > RECORDING_MAX_BYTES) throw new Error('recording not usable');
    const file = await getObjectBytes(m.recording.key, RECORDING_MAX_BYTES);
    if (!file) throw new Error('recording not found');
    if (sniffAudio(file.bytes) !== ext) throw new Error('not audio of the stored type');
    const facts = [`Client: ${m.project?.clientUserId ?? 'unknown'}`, `Meeting time: ${when.format(m.scheduledAt)} (Asia/Dhaka)`];
    if (m.note) facts.push(`Note from the person who scheduled it: ${m.note}`);
    return {
      system:
        'You turn a recorded client meeting into notes for the team doing the work. Use only what is said in the recording. ' +
        'Never invent names, prices, dates or promises. If a part cannot be heard, write [unclear].',
      task:
        'Listen to the attached recording. Answer with one JSON object only, no other text: ' +
        '{"transcript": "the full transcript, one line per turn, each starting with Speaker 1:, Speaker 2: and so on", ' +
        `"summary": ["exactly ${SUMMARY_LINES} short lines saying what was decided and what the client wants"], ` +
        '"actionItems": ["each thing the team must do after this meeting, one short imperative sentence each; an empty list when there is none"]}',
      data: [{ label: 'Meeting', text: facts.join('\n') }],
      files: [{ mimeType: GEMINI_TYPE[ext], dataBase64: file.bytes.toString('base64') }],
      maxOutputTokens: 8192,
    };
  },
  async finish(text, ctx) {
    const result = parseRecordingAnswer(text);
    const meetingId = meetingIdOf(ctx.input);
    if (!meetingId || !ctx.projectId) throw new Error('meeting recording needs a meeting');
    const m = await loadMeeting(ctx.db, meetingId, ctx.projectId);
    if (!m) throw new Error('meeting not found');
    await createMeetingTasks(ctx.db, meetingId, taskOrderOf(m), result.actionItems);
    return JSON.stringify(result);
  },
  async view(text) {
    const r = readRecordingResult(text);
    if (!r) return { text };
    return { text: r.summary.join('\n'), transcript: r.transcript, summary: r.summary, actionItems: r.actionItems };
  },
});
