import { z } from 'zod';
import { registerAiFeature, type AiBuildContext } from '../ai.registry';
import { threadLinesFor } from './askThread';
import { MEETING_RECORDING, readRecordingResult } from './meetingRecording';
import { STAGE_LABEL } from '../../Work/work.stage';
import { assigneesSelect } from '../../Work/work.assignees';
import { checkFacts } from './clientUpdate';
import { BASE_STYLE, DATE_MARK, FEATURE_MARK, GUIDES, PRICE_MARK, SHORTER_MAX_WORDS, capWords, type GuideKey } from './writingGuides';

// ADR 0078: the thread bot's quick questions. Each one is a fixed task with its own prompt, written from the same
// facts: the project and its current order, open tickets and issues, meetings with their summaries, and the thread
// items the asker may open (held QC items never). The bot only drafts; a person reads it and sends it.
// ADR 0141: each quick question carries a writing guide with two examples. The drafts (next message, handover note)
// get the same date/price check as the client update, an optional "Make shorter" style, and one source line.

export const THREAD_BOT = 'threadBot';

export const THREAD_BOT_TASKS = ['SUMMARY', 'OPEN_ITEMS', 'NEXT_UPDATE', 'HANDOVER', 'DEADLINE_RISK', 'MEETINGS', 'DELIVERY_CHECK'] as const;
export type ThreadBotTask = (typeof THREAD_BOT_TASKS)[number];

export const threadBotInput = z
  .object({
    task: z.enum(THREAD_BOT_TASKS),
    side: z.enum(['SALES', 'OPERATION']).optional(),
    /** ADR 0141: "Make shorter" on a draft. */
    style: z.enum(['shorter']).optional(),
  })
  .strict();

const MAX_TICKETS = 20;
const MAX_ISSUES = 10;
const MAX_MEETINGS = 5;
const ISSUE_CHARS = 400;

const TICKET_LABEL: Record<string, string> = {
  REQUEST_INFO: 'Ops asked Sales for information',
  CLIENT_ISSUE: 'Client issue',
  REQUEST_DELIVERY: 'Delivery requested',
  CLIENT_WANTS_UPDATE: 'Client wants an update',
  NEW_ORDER_UNASSIGNED: 'New order not assigned yet',
  QC_WAITING: 'Waiting for QC',
  NO_DAILY_LOG: 'No daily log yet',
  CLIENT_UPDATE_DUE: 'Client update due',
  ESCALATION: 'Escalation',
};
const SIDE_WORD: Record<string, string> = {
  SALES: 'Sales',
  OPERATION: 'Operation',
};

const day = (d: Date | null | undefined) => (d ? `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'not set');
const hoursSince = (d: Date, now: Date) => Math.max(0, Math.round((now.getTime() - d.getTime()) / 3_600_000));

/** The facts block: everything except the thread itself. */
export const factsFor = async (ctx: AiBuildContext, now: Date): Promise<string> => {
  const projectId = ctx.projectId as string;
  const p = await ctx.db.project.findUnique({
    where: { id: projectId },
    select: {
      name: true,
      clientUserId: true,
      profileName: true,
      status: true,
      deadlineAt: true,
      team: { select: { name: true } },
      currentOrder: {
        select: {
          orderNumber: true,
          orderKey: true,
          opsStage: true,
          progress: true,
          deadlineAt: true,
          internalDeadlineAt: true,
          assignee: { select: { fullName: true } },
          assignees: assigneesSelect,
        },
      },
    },
  });
  if (!p) throw new Error('no project');
  const [tickets, issues, meetings] = await Promise.all([
    ctx.db.ticket.findMany({
      where: { projectId, status: 'OPEN' },
      orderBy: { openedAt: 'asc' },
      take: MAX_TICKETS,
      select: { type: true, ownerSide: true, openedAt: true },
    }),
    ctx.db.issueEntry.findMany({
      where: { projectId, status: { in: ['OPEN', 'WIP', 'DISPUTE'] } },
      orderBy: { createdAt: 'desc' },
      take: MAX_ISSUES,
      select: { summary: true, status: true, riskLevel: true },
    }),
    ctx.db.updateMeeting.findMany({
      where: { projectId, cancelledAt: null },
      orderBy: { scheduledAt: 'desc' },
      take: MAX_MEETINGS,
      select: { id: true, scheduledAt: true, note: true },
    }),
  ]);
  const summaries = meetings.length
    ? await ctx.db.aiResult.findMany({
        where: { projectId, feature: MEETING_RECORDING, status: 'OK' },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { input: true, text: true },
      })
    : [];
  const summaryOf = new Map<string, { summary: string[]; actionItems: string[] }>();
  for (const s of summaries) {
    const id = (s.input as { meetingId?: unknown } | null)?.meetingId;
    const r = readRecordingResult(s.text);
    if (typeof id === 'string' && r && !summaryOf.has(id)) summaryOf.set(id, r);
  }

  const o = p.currentOrder;
  const lines = [
    `Now: ${day(now)}`,
    `Project: ${p.name || p.clientUserId}; client ${p.clientUserId}; profile ${p.profileName ?? 'not stated'}; KAM status ${p.status}; Ops team ${
      p.team?.name ?? 'none yet'
    }`,
    o
      ? `Current order: ${o.orderNumber ?? o.orderKey}; stage ${STAGE_LABEL[o.opsStage]}; progress ${o.progress ?? 0}%; deadline ${day(
          o.deadlineAt ?? p.deadlineAt,
        )}; internal deadline ${day(o.internalDeadlineAt)}; assigned to ${o.assignees.length ? o.assignees.map((a) => a.user.fullName).join(', ') : (o.assignee?.fullName ?? 'nobody')}`
      : `Current order: none; deadline ${day(p.deadlineAt)}`,
    `Open tickets (${tickets.length}):`,
    ...(tickets.length
      ? tickets.map((t) => `- ${TICKET_LABEL[t.type] ?? t.type}, waiting on ${SIDE_WORD[t.ownerSide] ?? t.ownerSide}, open ${hoursSince(t.openedAt, now)} h`)
      : ['- none']),
    `Open issues (${issues.length}):`,
    ...(issues.length ? issues.map((i) => `- ${i.status}, risk ${i.riskLevel}: ${i.summary.slice(0, ISSUE_CHARS)}`) : ['- none']),
    `Meetings (${meetings.length}):`,
    ...(meetings.length
      ? meetings.flatMap((m) => {
          const s = summaryOf.get(m.id);
          return [
            `- ${day(m.scheduledAt)}${m.scheduledAt > now ? ' (upcoming)' : ''}${m.note ? `; note: ${m.note}` : ''}`,
            ...(s ? [`  Summary: ${s.summary.join(' ')}`, ...(s.actionItems.length ? [`  Action items: ${s.actionItems.join('; ')}`] : [])] : []),
          ];
        })
      : ['- none']),
  ];
  return lines.join('\n');
};

const RULES =
  "You help a colleague on a software agency's project work thread. Use only the Facts and Thread blocks; never invent names, dates, prices, " +
  'files or promises, and never guess. If something is not in the blocks, say it is not recorded. Write plain text, short lines, no markdown headings, ' +
  'no item ids. Write in English. ';

/** ADR 0141: the quick questions whose answer is a draft a person posts (date/price check, source line, Make shorter). */
export const THREAD_BOT_DRAFTS: readonly ThreadBotTask[] = ['NEXT_UPDATE', 'HANDOVER'];
export const SOURCE_LINE = 'Source:';

const guideKey = (task: ThreadBotTask, side: string): GuideKey => (task === 'NEXT_UPDATE' ? (side === 'SALES' ? 'NEXT_UPDATE_SALES' : 'NEXT_UPDATE_OPERATION') : task);

/** The full system and task for one quick question (exported for tests). */
export const threadBotPrompt = (task: ThreadBotTask, side: string, style?: 'shorter'): { system: string; task: string; tokens: number } => {
  const t = TASKS[task](side);
  const draft = THREAD_BOT_DRAFTS.includes(task);
  const shorter = draft && style === 'shorter';
  return {
    system: `${t.system}\n${draft ? `${BASE_STYLE}\n` : ''}${GUIDES[guideKey(task, side)]}${shorter ? `\n${GUIDES.SHORTER}` : ''}`,
    task: shorter ? `${t.task} Make it shorter: at most ${SHORTER_MAX_WORDS} words.` : t.task,
    tokens: shorter ? Math.min(t.tokens, 300) : t.tokens,
  };
};

/** The newest thread item's time, from the first (newest) thread line. */
const newestAt = (lines: string[]): string | null => {
  const m = /^\[item [^\]]+\]\s+(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC/.exec(lines[0] ?? '');
  return m ? new Date(`${m[1]}T${m[2]}:00Z`).toISOString() : null;
};

/** Splits the stored draft from its last "Source: thread <iso|none>" line. */
export const splitThreadDraft = (stored: string): { text: string; at: string | null; hasSource: boolean } => {
  const lines = stored.split('\n');
  const last = lines[lines.length - 1] ?? '';
  const m = new RegExp(`^${SOURCE_LINE} thread (\\S+)$`).exec(last.trim());
  if (!m) return { text: stored.trim(), at: null, hasSource: false };
  const at = m[1] !== 'none' && !Number.isNaN(Date.parse(m[1])) ? new Date(m[1]).toISOString() : null;
  return { text: lines.slice(0, -1).join('\n').trim(), at, hasSource: true };
};

const TASKS: Record<ThreadBotTask, (side: string) => { system: string; task: string; tokens: number }> = {
  SUMMARY: () => ({
    system: RULES + 'Write a summary of where this project stands.',
    task: 'Summarise the project in at most 6 bullet lines starting with "- ": what the client wants, what is done, what is in progress, and anything blocked. End with one line "Status: " and the stage and progress.',
    tokens: 700,
  }),
  OPEN_ITEMS: () => ({
    system: RULES + 'List what is still open.',
    task: 'List every open ticket and open issue, and any question in the thread that has no reply yet, one per line starting with "- ", saying who it waits on and for how long. If nothing is open, reply only "Nothing is open."',
    tokens: 600,
  }),
  NEXT_UPDATE: (side) => ({
    system:
      RULES +
      (side === 'SALES'
        ? 'You draft the next message a Sales person posts to the Operation team in this thread.'
        : 'You draft the next work update an Operation person posts to the Sales team in this thread.'),
    task:
      side === 'SALES'
        ? 'Write a short, polite message (2 to 5 sentences) to the Operation team, as the Sales side ("we"): answer what they asked last if it can be answered from the blocks, pass on what the client wants, and ask for anything missing. Anything waiting on Sales is your own next step; never say you are waiting on yourselves. No greeting line longer than 3 words.'
        : 'Write a short work update (2 to 5 sentences) for the Sales team, as the Operation side ("we"): what was done, what is next, the progress, and any question for the client. Anything waiting on Operation is your own next step; never say you are waiting on yourselves. No greeting line longer than 3 words.',
    tokens: 500,
  }),
  HANDOVER: () => ({
    system: RULES + 'You write a handover note for the person taking over this project on the next shift.',
    task: 'Write a handover note in at most 7 lines starting with "- ": current stage and progress, what was done last, what is waiting and on whom, the deadline, promises made to the client, and the first thing to do next.',
    tokens: 700,
  }),
  DEADLINE_RISK: () => ({
    system: RULES + 'You judge whether the deadline is at risk, from the Facts and Thread only.',
    task: 'Start with one line "Risk: Low", "Risk: Medium" or "Risk: High". Then give at most 3 lines starting with "- " with the reasons (time left to the deadline from Now, progress, open tickets, blockers). If the deadline is not set, say so and use "Risk: Unknown".',
    tokens: 400,
  }),
  MEETINGS: () => ({
    system: RULES + "You recap this project's meetings.",
    task: 'For each meeting in Facts, newest first, write one line with the date and what was decided, then its open action items. Mention an upcoming meeting first. If there are no meetings, reply only "No meetings on this project."',
    tokens: 600,
  }),
  DELIVERY_CHECK: () => ({
    system: RULES + 'Nothing may be marked Delivered without proof. You check whether this project is ready to be delivered.',
    task: 'Start with one line "Ready: Yes", "Ready: No" or "Ready: Unclear". Then list, one per line starting with "- ", what is missing before delivery: QC passed, a Delivery update with files in the thread, open tickets or issues, and the Delivered screenshot as proof. Only use what the blocks show.',
    tokens: 500,
  }),
};

registerAiFeature({
  name: THREAD_BOT,
  needsProject: true,
  inputSchema: threadBotInput,
  async build(ctx) {
    if (!ctx.projectId) throw new Error('no project');
    const { task, side, style } = threadBotInput.parse(ctx.input);
    // threadLinesFor checks the asker may still open the project (and is not a Viewer) before anything is read.
    const thread = (await threadLinesFor(ctx)).map((l) => l.replace(/^\[item [^\]]+\]\s*/, ''));
    const now = new Date();
    const facts = await factsFor(ctx, now);
    const t = threadBotPrompt(task, side ?? 'OPERATION', style);
    return {
      system: t.system,
      task: t.task,
      data: [
        { label: 'Facts', text: facts },
        {
          label: 'Thread',
          text: thread.length ? thread.join('\n') : '(no messages yet)',
        },
      ],
      maxOutputTokens: t.tokens,
    };
  },
  // ADR 0141: drafts only. A date or price not in the facts or thread becomes a marker, then one source line.
  async finish(text, ctx) {
    const { task, style } = threadBotInput.parse(ctx.input);
    if (!THREAD_BOT_DRAFTS.includes(task)) return text;
    const lines = await threadLinesFor(ctx);
    const facts = await factsFor(ctx, new Date());
    const body = text
      .split('\n')
      .filter((l) => !l.trim().startsWith(SOURCE_LINE))
      .join('\n')
      .trim();
    const checked = checkFacts(style === 'shorter' ? capWords(body, SHORTER_MAX_WORDS) : body, `${facts}\n${lines.join('\n')}`);
    return `${checked.text}\n${SOURCE_LINE} thread ${newestAt(lines) ?? 'none'}`;
  },
  async view(text) {
    const d = splitThreadDraft(text);
    if (!d.hasSource) return { text: d.text };
    const count = (m: string) => d.text.split(m).length - 1;
    return { text: d.text, source: { label: 'Thread', at: d.at }, flagged: { dates: count(DATE_MARK), prices: count(PRICE_MARK), features: count(FEATURE_MARK) } };
  },
});
