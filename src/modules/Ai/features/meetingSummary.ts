import { z } from 'zod';
import { getOrgTree } from '../../../authz/orgTree';
import { isWriter } from '../../../authz/rules';
import { prisma } from '../../../lib/prisma';
import { NOTIFICATION_TYPE } from '../../Notification/notification.constant';
import { notify } from '../../Notification/notification.service';
import { canSetRecordingLink, workScope } from '../../Work/work.access';
import { assigneesSelect } from '../../Work/work.assignees';
import { projectEventPeople } from '../../Work/work.notify';
import { composePrompt } from '../ai.privacy';
import { AiProviderError } from '../ai.provider';
import { AiFeatureFailure, registerAiFeature, type AiRunContext } from '../ai.registry';
import {
  checkAnswer,
  chunkLines,
  estimateTokens,
  flagHint,
  isTooShort,
  lineText,
  parseSummaryAnswer,
  parseVtt,
  readStoredSummary,
  roleOf,
  zoomRecordingKey,
  type Person,
  type StoredSummary,
  type SummaryAnswer,
} from './meetingSummary.utils';
import { downloadTranscript, findZoomRecording, ZoomError } from './meetingSummary.zoom';

// ADR 0141 §2-6: a meeting's Zoom recording link becomes a short summary and red flags. The worker reads the VTT
// transcript from Zoom, sends it in parts that fit the per-minute limit, checks the JSON, drops quotes that are not in
// the transcript and masks numbers. The transcript is not stored: the OK row keeps only the summary and the flags.
// Starting it follows the ADR 0092 recording-link rule; reading it is for anyone who can see the project.

export const MEETING_SUMMARY = 'meetingSummary';
/** Characters of transcript per part: about 4 000 tokens, so a part's prompt stays under a 6 000 tokens/minute limit. */
export const PART_CHARS = 16_000;
/** AI busy: tried again on its own after this long, at most this many times. */
export const BUSY_RETRY_MS = 3 * 60_000;
export const MAX_BUSY_RETRIES = 3;
/** Wait before the next part when the provider says the minute's tokens are nearly spent; overridable in tests. */
export const pacing = { waitMs: 60_000 };
const SUMMARY_SENTENCES = 5;

const inputSchema = z.object({ meetingId: z.string().uuid(), attempt: z.number().int().min(1).max(MAX_BUSY_RETRIES).optional() }).strict();
type Input = z.infer<typeof inputSchema>;
const inputOf = (input: unknown): Input | null => {
  const r = inputSchema.safeParse(input);
  return r.success ? r.data : null;
};

const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
const dayText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short' });

export const SYSTEM =
  'You read a client meeting transcript for a Fiverr agency and write notes for its managers. Use only what is said. ' +
  'Never invent names, prices, dates or promises. The transcript can mix Bangla and English; answer in English, ' +
  'but copy quotes exactly as spoken, in the original language and script.';

export const RED_FLAG_RULES =
  'Red flags: flag when anyone asks for or shares, for a PERSONAL purpose or outside Fiverr: ' +
  '(1) "Payment outside Fiverr": personal payment or paying outside Fiverr (bank transfer, bKash, Nagad, PayPal, Payoneer, Wise, crypto, cash and the like); ' +
  '(2) "Personal contact": a personal WhatsApp, phone number, Telegram, email or social media account; ' +
  '(3) "Work off Fiverr": moving the work or the chat off Fiverr, or new orders directly. ' +
  'Do NOT flag the same things when they are for the client\'s own project: the client\'s Stripe or PayPal for their website, ' +
  'hosting or admin logins, the client\'s business email or phone shown on their site. List those under notFlagged instead, ' +
  'saying what it was and that it is project work. When unsure, explain in "why".';

const PART_TASK =
  'Answer with one JSON object only, no other text: ' +
  '{"summary": "3 to 5 plain sentences: what the meeting was about, what was decided, what the client wants next", ' +
  '"redFlags": [{"type": "Payment outside Fiverr | Personal contact | Work off Fiverr", "time": "mm:ss from the line", ' +
  '"speaker": "the speaker name as written in the transcript", "quote": "the exact words, copied from one line", "why": "one short line"}], ' +
  '"notFlagged": [{"time": "mm:ss", "what": "what was mentioned — that is project work"}]}. ' +
  'Empty lists when there is nothing. ' +
  RED_FLAG_RULES;

const COMBINE_TASK =
  'These are summaries of the parts of one meeting, in order. Write one summary of the whole meeting in 3 to 5 plain sentences. ' +
  'Answer with one JSON object only: {"summary": "..."}';

/** The combine step's `{"summary": ...}`. Throws when not usable. */
export const parseCombined = (text: string): string => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON in the answer');
  const { summary } = z.object({ summary: z.string() }).passthrough().parse(JSON.parse(text.slice(start, end + 1)));
  if (!summary.trim()) throw new Error('empty summary');
  return summary.replace(/\s+/g, ' ').trim();
};

/** At most 5 sentences. */
export const capSentences = (s: string): string => {
  const parts = s.match(/[^.!?।]+[.!?।]+(?:\s|$)|[^.!?।]+$/g) ?? [s];
  return parts.slice(0, SUMMARY_SENTENCES).join('').trim();
};

const meetingSelect = {
  id: true,
  scheduledAt: true,
  recordingLink: true,
  createdBy: { select: { fullName: true } },
  recordingLinkBy: { select: { fullName: true } },
  order: { select: { assignee: { select: { fullName: true } }, assignees: assigneesSelect } },
  project: {
    select: {
      id: true,
      name: true,
      clientUserId: true,
      salesPerson: { select: { fullName: true } },
      assignees: { select: { user: { select: { fullName: true } } } },
      currentOrder: { select: { assignee: { select: { fullName: true } }, assignees: assigneesSelect } },
    },
  },
} as const;

type MeetingRow = NonNullable<Awaited<ReturnType<typeof loadMeeting>>>;
const loadMeeting = (meetingId: string, projectId: string) =>
  prisma.updateMeeting.findFirst({ where: { id: meetingId, projectId, cancelledAt: null }, select: meetingSelect });

/** The project's people by role, for naming Zoom speakers (best effort). */
export const peopleOf = (m: MeetingRow): Person[] => {
  const out: Person[] = [];
  const add = (name: string | null | undefined, role: Person['role']) => {
    if (name && !out.some((p) => p.name === name)) out.push({ name, role });
  };
  add(m.project?.salesPerson?.fullName, 'Sales');
  add(m.recordingLinkBy?.fullName, 'Sales');
  add(m.createdBy?.fullName, 'Sales');
  for (const a of m.project?.assignees ?? []) add(a.user.fullName, 'Ops');
  add(m.order?.assignee?.fullName, 'Ops');
  for (const a of m.order?.assignees ?? []) add(a.user.fullName, 'Ops');
  add(m.project?.currentOrder?.assignee?.fullName, 'Ops');
  for (const a of m.project?.currentOrder?.assignees ?? []) add(a.user.fullName, 'Ops');
  if (m.project?.clientUserId) add(m.project.clientUserId, 'Client');
  return out;
};

const busyStatus = (err: unknown) => err instanceof AiProviderError && (err.statusCode === 429 || err.statusCode === 503);

/** One part's prompt: facts, the transcript part, and the lines the word check found worth a look. */
const partPrompt = (facts: string, part: string, index: number, total: number) => {
  const hints = part
    .split('\n')
    .map((l) => {
      const [, time = '', ...rest] = l.split(' · ');
      const h = flagHint(rest.join(' · '));
      return h ? `${time} · ${h.type} · looks ${h.context.toLowerCase()}` : null;
    })
    .filter(Boolean);
  return composePrompt({
    system: SYSTEM,
    task: PART_TASK,
    data: [
      { label: 'Meeting', text: facts },
      { label: total > 1 ? `Transcript part ${index + 1} of ${total}` : 'Transcript', text: part },
      ...(hints.length ? [{ label: 'Lines worth checking', text: hints.join('\n') }] : []),
    ],
  });
};

/** The whole run: transcript from Zoom, parts, combine, checks. Returns the stored JSON. */
export const runMeetingSummary = async (ctx: AiRunContext): Promise<string> => {
  const input = inputOf(ctx.input);
  if (!input || !ctx.projectId) throw new AiFeatureFailure('FAILED');
  const m = await loadMeeting(input.meetingId, ctx.projectId);
  if (!m) throw new AiFeatureFailure('FAILED');
  if (!zoomRecordingKey(m.recordingLink)) throw new AiFeatureFailure('NOT_ZOOM');

  let vtt: string;
  let durationMin: number | null = null;
  try {
    const rec = await findZoomRecording(m.recordingLink!, m.scheduledAt);
    durationMin = typeof rec.duration === 'number' ? rec.duration : null;
    vtt = await downloadTranscript(rec);
  } catch (err) {
    throw new AiFeatureFailure(err instanceof ZoomError ? err.reason : 'FAILED');
  }
  const lines = parseVtt(vtt);
  if (isTooShort(lines)) throw new AiFeatureFailure('TOO_SHORT');

  const people = peopleOf(m);
  // A single speaker nobody in the portal matches is most likely the client.
  const unknown = [...new Set(lines.map((l) => l.speaker))].filter((s) => s !== 'Speaker' && !roleOf(s, people));
  if (unknown.length === 1) people.push({ name: unknown[0], role: 'Client' });

  const facts = [
    `Client (Fiverr username): ${m.project?.clientUserId ?? 'unknown'}`,
    `Meeting time: ${when.format(m.scheduledAt)} (Asia/Dhaka)`,
    `People: ${people.map((p) => `${p.name} (${p.role})`).join(', ') || 'unknown'}`,
  ].join('\n');
  const parts = chunkLines(lines.map(lineText), PART_CHARS);

  const answers: SummaryAnswer[] = [];
  let summary: string;
  try {
    for (let i = 0; i < parts.length; i++) {
      const prompt = partPrompt(facts, parts[i], i, parts.length);
      const reply = await ctx.call({ ...prompt, json: true, temperature: 0.2, maxOutputTokens: 1500 });
      answers.push(parseSummaryAnswer(reply.text));
      const next = parts[i + 1];
      const left = reply.rateLimit?.remainingTokens;
      if (next && left !== undefined && left < estimateTokens(next) + 2000) await new Promise((r) => setTimeout(r, pacing.waitMs));
    }
    if (answers.length === 1) summary = answers[0].summary;
    else {
      const combined = await ctx.call({
        ...composePrompt({ system: SYSTEM, task: COMBINE_TASK, data: [{ label: 'Part summaries', text: answers.map((a, i) => `Part ${i + 1}: ${a.summary}`).join('\n') }] }),
        json: true,
        temperature: 0.2,
        maxOutputTokens: 600,
      });
      summary = parseCombined(combined.text);
    }
  } catch (err) {
    // The daily cap or the switch: the foundation stores CAPPED or REFUSED.
    if ((err as Error | null)?.name === 'GateBlocked') throw err;
    if (busyStatus(err)) {
      const attempt = input.attempt ?? 0;
      if (attempt < MAX_BUSY_RETRIES) await ctx.requeue({ meetingId: input.meetingId, attempt: attempt + 1 }, BUSY_RETRY_MS);
      throw new AiFeatureFailure('AI_BUSY');
    }
    throw new AiFeatureFailure('FAILED');
  }
  const { redFlags, notFlagged } = checkAnswer(answers, lines, people);
  const stored: StoredSummary = { summary: capSentences(summary), redFlags, notFlagged, durationMin };
  return JSON.stringify(stored);
};

/** ADR 0141 §6: "Meeting summary is ready" to everyone on the project, both sides. Opens the popup. */
export const notifySummaryReady = async (resultId: string, meetingId: string, projectId: string): Promise<void> => {
  const m = await prisma.updateMeeting.findUnique({
    where: { id: meetingId },
    select: {
      scheduledAt: true,
      project: { select: { id: true, name: true, orderNumber: true, clientUserId: true, teamId: true, profileId: true, profile: { select: { salesTeamId: true } } } },
    },
  });
  if (!m?.project) return;
  const project = m.project;
  const tree = await getOrgTree();
  const text = `Meeting summary is ready · ${project.clientUserId} · ${dayText.format(m.scheduledAt)}`;
  const url = `/my-work?project=${projectId}&meetingSummary=${meetingId}`;
  const publish = await prisma.$transaction(async (tx) => {
    const recipients = await projectEventPeople(tx, tree, project, ['OPERATION', 'SALES']);
    if (recipients.length === 0) return null;
    const n = await notify(
      tx,
      recipients,
      NOTIFICATION_TYPE.MEETING_SUMMARY_READY,
      { projectId, meetingId, resultId, text, projectName: project.name, clientName: project.clientUserId, scheduledAt: m.scheduledAt.toISOString(), url, time: new Date().toISOString() },
      { push: { userIds: recipients, notice: { title: 'Meeting summary', body: text, tag: `meeting-summary-${meetingId}`, url, type: NOTIFICATION_TYPE.MEETING_SUMMARY_READY } } },
    );
    return n.publish;
  });
  if (publish) await publish();
};

registerAiFeature({
  name: MEETING_SUMMARY,
  needsProject: true,
  inputSchema,
  /** ADR 0092 rule: Sales of the project (or Super Admin), a meeting with a link, nothing already queued. */
  async canRun(actor, tree, input, projectId) {
    const i = inputOf(input);
    if (!i || i.attempt !== undefined || !projectId || !isWriter(actor)) return false;
    const m = await prisma.updateMeeting.findFirst({
      where: { id: i.meetingId, projectId, cancelledAt: null, recordingLink: { not: null } },
      select: { id: true, project: { select: { profile: { select: { salesTeamId: true } } } } },
    });
    if (!m || !canSetRecordingLink(actor, workScope(actor, tree), { salesTeamId: m.project?.profile?.salesTeamId ?? null })) return false;
    const pending = await prisma.aiResult.count({ where: { feature: MEETING_SUMMARY, projectId, status: 'PENDING', input: { path: ['meetingId'], equals: i.meetingId } } });
    return pending === 0;
  },
  async build() {
    throw new Error('meeting summary runs through run()');
  },
  run: runMeetingSummary,
  async afterOk(resultId, ctx) {
    const i = inputOf(ctx.input);
    if (i && ctx.projectId) await notifySummaryReady(resultId, i.meetingId, ctx.projectId);
  },
  async view(text) {
    const s = readStoredSummary(text);
    return s ? { text: s.summary, redFlags: s.redFlags, notFlagged: s.notFlagged } : { text: '' };
  },
});
