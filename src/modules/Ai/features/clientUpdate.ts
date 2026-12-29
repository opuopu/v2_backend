import { z } from 'zod';
import { getOrgTree } from '../../../authz/orgTree';
import type { Actor } from '../../../authz/types';
import { prisma } from '../../../lib/prisma';
import { TICKET_NAME } from '../../Ticket/ticket.constant';
import { CLIENT_UPDATE_KINDS } from '../../Ticket/ticket.service';
import { clientUpdateAccess } from '../../Work/work.clientUpdate';
import type { AiBuildContext } from '../ai.registry';
import { notHeldWhere } from '../../Work/work.qcgate';
import { registerAiFeature } from '../ai.registry';
import { BASE_STYLE, CLIENT_UPDATE_MAX_WORDS, DATE_MARK, FEATURE_MARK, GUIDES, PRICE_MARK, SHORTER_MAX_WORDS, capWords } from './writingGuides';

// T-310 / ADR 0063 §9 item 1, spec Part 8 item 1: the client update draft, for Sales of the project's profile only
// (the holder, or a Lead or Manager of that Sales team). The prompt reads only the asked project's current order: the
// last daily logs, the last meeting notes, the open tickets and the last client update. With no daily log in the last
// 48 hours (or no current order) the safe line is stored and the model is never called. The model is told never to
// add dates, prices or features; `finish` also replaces any date or money amount it wrote that is not in the sources
// with a visible marker, and appends the source ids. "Shorter" re-runs from the asker's previous result only.
// ADR 0141: a writing guide with examples, greeting → progress → next step → sign-off, at most 90 words; the markers
// are the short [date?] / [price?] / [feature?]; mode 'calm' is "Calm a worried client" on the same sources and
// checks; style 'shorter' asks for a shorter fresh draft; the view returns one `source` line.

export const CLIENT_UPDATE = 'clientUpdate';
export const SAFE_LINE = 'The team will share a detailed update tomorrow morning.';
export const DATE_REMOVED = DATE_MARK;
export const PRICE_REMOVED = PRICE_MARK;
export const FEATURE_FLAG = FEATURE_MARK;
export const SOURCES = 'Sources:';
const STALE_MS = 48 * 3_600_000;
const LOGS = 3;
const MEETINGS = 2;
const BODY_MAX = 1000;

export const clientUpdateInput = z
  .object({
    shorterOf: z.string().uuid().optional(),
    /** ADR 0141: 'calm' = "Calm a worried client". */
    mode: z.enum(['update', 'calm']).optional(),
    /** ADR 0141: "Make shorter" on a fresh draft. */
    style: z.enum(['shorter']).optional(),
  })
  .strict();
export type ClientUpdateInput = z.infer<typeof clientUpdateInput>;

type SourceKind = 'log' | 'meeting' | 'update' | 'ticket';
type Source = { kind: SourceKind; id: string; label: string; text: string };

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const cut = (s: string) => (s.length > BODY_MAX ? `${s.slice(0, BODY_MAX)}…` : s);

// ───────────────────────── Fact check (pure, exported for tests) ─────────────────────────

const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthNo = (m: string) => MONTHS.indexOf(m.slice(0, 3).toLowerCase()) + 1;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Each pattern gives a key, so "5 Dec", "Dec 5th" and "2026-12-05" count as the same date. */
const DATE_RULES: [RegExp, (m: RegExpExecArray) => string][] = [
  [/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/gi, (m) => `md:${Number(m[2])}-${Number(m[3])}`],
  [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b\\.?(?:,?\\s+\\d{4})?`, 'gi'), (m) => `md:${monthNo(m[2])}-${Number(m[1])}`],
  [new RegExp(`\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?`, 'gi'), (m) => `md:${monthNo(m[1])}-${Number(m[2])}`],
  [/\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g, (m) => norm(m[0])],
  [/\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/gi, (m) => norm(m[0])],
  [/\b(?:tomorrow|tonight|this (?:week|weekend|evening|month)|next (?:week|month|few days)|end of (?:the )?(?:day|week|month))\b/gi, (m) => norm(m[0])],
  [/\b(?:in|within)\s+(?:\d+|a|an|one|two|three|four|five|a few|few|a couple of)\s+(?:more\s+)?(?:hours?|days?|weeks?|months?)\b/gi, (m) => norm(m[0])],
  [/\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/gi, (m) => norm(m[0]).replace(/\s/g, '')],
];
const num = (s: string) => `amt:${Number(s.replace(/,/g, ''))}`;
const PRICE_RULES: [RegExp, (m: RegExpExecArray) => string][] = [
  [/(?:\$|US\$|USD\s?|BDT\s?|৳\s?)(\d[\d,]*(?:\.\d+)?)/gi, (m) => num(m[1])],
  [/\b(\d[\d,]*(?:\.\d+)?)\s?(?:usd|dollars?|bucks|bdt|taka|tk)\b/gi, (m) => num(m[1])],
];

const keysOf = (text: string, rules: [RegExp, (m: RegExpExecArray) => string][]): Set<string> => {
  const out = new Set<string>();
  for (const [re, key] of rules) for (const m of text.matchAll(new RegExp(re.source, re.flags))) out.add(key(m as RegExpExecArray));
  return out;
};

const strip = (text: string, rules: [RegExp, (m: RegExpExecArray) => string][], allowed: Set<string>, marker: string) => {
  let n = 0;
  let out = text;
  for (const [re, key] of rules) {
    out = out.replace(new RegExp(re.source, re.flags), (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      if (allowed.has(key(m))) return args[0] as string;
      n += 1;
      return marker;
    });
  }
  return { text: out, n };
};

/**
 * Replaces every date, time or money amount in the draft that is not in the source text with a marker. Returns the
 * text and how many of each were flagged.
 */
export const checkFacts = (draft: string, sourceText: string): { text: string; dates: number; prices: number } => {
  const p = strip(draft, PRICE_RULES, keysOf(sourceText, PRICE_RULES), PRICE_REMOVED);
  const d = strip(p.text, DATE_RULES, keysOf(sourceText, DATE_RULES), DATE_REMOVED);
  return { text: d.text, dates: d.n, prices: p.n };
};

/** The stored text is the draft, then one "Sources:" line of kind:id pairs. */
export const splitStored = (stored: string): { draft: string; refs: { kind: SourceKind; id: string }[] } => {
  const lines = stored.split('\n');
  const last = lines[lines.length - 1] ?? '';
  if (!last.startsWith(SOURCES)) return { draft: stored.trim(), refs: [] };
  const refs = last
    .slice(SOURCES.length)
    .split(',')
    .map((s) => s.trim())
    .map((s) => /^(log|meeting|update|ticket):([0-9a-f-]{36})$/i.exec(s))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ kind: m[1].toLowerCase() as SourceKind, id: m[2].toLowerCase() }));
  return { draft: lines.slice(0, -1).join('\n').trim(), refs };
};
const joinStored = (draft: string, refs: { kind: string; id: string }[]) => `${draft}\n${SOURCES} ${refs.length ? refs.map((r) => `${r.kind}:${r.id}`).join(', ') : 'none'}`;

// ───────────────────────── Data ─────────────────────────

/** The asker as the rules see them, read fresh in the worker (a released hold or a block since asking counts). */
const loadAsker = async (ctx: AiBuildContext): Promise<Actor> => {
  const u = await ctx.db.user.findUnique({
    where: { id: ctx.userId },
    select: {
      id: true,
      systemRole: true,
      accountStatus: true,
      deletedAt: true,
      memberships: { select: { unitId: true, position: true } },
      toolPermissions: { select: { permission: true } },
      complaintManager: { select: { id: true } },
    },
  });
  if (!u || u.deletedAt !== null || u.accountStatus !== 'ACTIVE') throw new Error('asker not active');
  return {
    id: u.id,
    systemRole: u.systemRole,
    accountStatus: u.accountStatus,
    deleted: false,
    memberships: u.memberships,
    toolPermissions: u.toolPermissions.map((t) => t.permission),
    isComplaintManager: u.complaintManager !== null,
  };
};

const requireAccess = async (ctx: AiBuildContext) => {
  if (!ctx.projectId) throw new Error('no project');
  const p = await clientUpdateAccess(ctx.db, await loadAsker(ctx), await getOrgTree(), ctx.projectId);
  if (!p) throw new Error('not allowed');
  return p;
};

/** The current order's sources, newest first. `stale` when there is no daily log in the last 48 hours. */
export const gatherClientUpdate = async (ctx: AiBuildContext, now: Date = new Date()): Promise<{ stale: boolean; sources: Source[] }> => {
  const projectId = ctx.projectId!;
  const p = await ctx.db.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } });
  const orderId = p?.currentOrderId;
  if (!orderId) return { stale: true, sources: [] };
  // T-338 / ADR 0072: a message held for QC is never AI context.
  const live = { projectId, orderId, cancelledAt: null, ...notHeldWhere };
  const [logs, meetings, last, tickets] = await Promise.all([
    ctx.db.workItem.findMany({ where: { ...live, kind: 'DAILY_LOG' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: LOGS, select: { id: true, body: true, progress: true, createdAt: true } }),
    ctx.db.workItem.findMany({
      where: { ...live, kind: 'MEETING' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MEETINGS,
      select: { id: true, body: true, createdAt: true, meeting: { select: { scheduledAt: true, note: true } } },
    }),
    ctx.db.workItem.findFirst({ where: { ...live, fromSide: 'SALES', kind: { in: [...CLIENT_UPDATE_KINDS] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, kind: true, body: true, createdAt: true } }),
    ctx.db.ticket.findMany({
      where: { projectId, status: 'OPEN', OR: [{ orderId }, { orderId: null }] },
      orderBy: { openedAt: 'asc' },
      select: { id: true, type: true, openedAt: true, item: { select: { body: true, projectId: true } } },
    }),
  ]);
  if (!logs[0] || now.getTime() - logs[0].createdAt.getTime() > STALE_MS) return { stale: true, sources: [] };
  const sources: Source[] = logs.map((l) => ({
    kind: 'log',
    id: l.id,
    label: 'Daily log',
    text: `Daily log, ${ymd(l.createdAt)}${l.progress !== null ? `, progress ${l.progress}%` : ''}:\n${cut(l.body)}`,
  }));
  for (const m of meetings) {
    const when = m.meeting?.scheduledAt ?? m.createdAt;
    sources.push({ kind: 'meeting', id: m.id, label: 'Meeting notes', text: `Meeting, ${ymd(when)}:\n${cut([m.body, m.meeting?.note ?? ''].filter(Boolean).join('\n'))}` });
  }
  if (last && !sources.some((s) => s.id === last.id)) sources.push({ kind: 'update', id: last.id, label: 'Last client update', text: `Last client update from Sales, ${ymd(last.createdAt)}:\n${cut(last.body)}` });
  for (const t of tickets) {
    // A ticket's item text only when it is this project's item.
    const body = t.item && t.item.projectId === projectId ? `: ${cut(t.item.body)}` : '';
    sources.push({ kind: 'ticket', id: t.id, label: 'Open ticket', text: `Open ticket "${TICKET_NAME[t.type] ?? t.type}", opened ${ymd(t.openedAt)}${body}` });
  }
  return { stale: false, sources };
};

/** The asker's own previous OK draft of this feature on this project. */
const previous = async (ctx: AiBuildContext, id: string) => {
  const row = await ctx.db.aiResult.findFirst({ where: { id, userId: ctx.userId, projectId: ctx.projectId, feature: CLIENT_UPDATE, status: 'OK' }, select: { text: true } });
  if (!row?.text) throw new Error('no previous draft');
  return splitStored(row.text);
};

/** The system prompt for a client message (exported for tests and the smoke check). */
export const clientUpdateSystem = (mode: 'update' | 'calm' = 'update'): string =>
  (mode === 'calm'
    ? 'You draft one short message a Sales person may send to a client who is worried about their order. '
    : 'You draft a short progress update a Sales person may send to a client about their order. ') +
  'Use only the facts in the data. ' +
  BASE_STYLE +
  '\n' +
  (mode === 'calm' ? GUIDES.CALM : GUIDES.CLIENT_UPDATE);

/** The task line for a fresh draft. */
export const clientUpdateTask = (mode: 'update' | 'calm' = 'update', style?: 'shorter'): string => {
  const max = style === 'shorter' ? SHORTER_MAX_WORDS : CLIENT_UPDATE_MAX_WORDS;
  const what = mode === 'calm' ? 'the message to the worried client' : 'the client update';
  return `Write ${what} from the blocks above in at most ${max} words, following the writing guide. Use the sender's first name from the Writer block for the sign-off.`;
};

const writerBlock = async (ctx: AiBuildContext) => {
  const [u, p] = await Promise.all([
    ctx.db.user.findUnique({ where: { id: ctx.userId }, select: { fullName: true } }),
    ctx.db.project.findUnique({ where: { id: ctx.projectId! }, select: { clientUserId: true } }),
  ]);
  const first = (u?.fullName ?? '').trim().split(/\s+/)[0] || 'the team';
  return { label: 'Writer', text: `Sender first name: ${first}\nClient username (not a real name; greet by a real name only if the data gives one): ${p?.clientUserId ?? 'unknown'}` };
};

registerAiFeature({
  name: CLIENT_UPDATE,
  needsProject: true,
  inputSchema: clientUpdateInput,
  async canRun(actor, tree, _input, projectId) {
    return !!projectId && !!(await clientUpdateAccess(prisma, actor, tree, projectId));
  },
  async build(ctx) {
    await requireAccess(ctx);
    const { shorterOf, mode, style } = clientUpdateInput.parse(ctx.input ?? {});
    if (shorterOf) {
      const prev = await previous(ctx, shorterOf);
      if (prev.draft === SAFE_LINE) return { system: '', task: '', data: [], fixedText: joinStored(SAFE_LINE, prev.refs) };
      return {
        system: `${clientUpdateSystem(mode)}\n${GUIDES.SHORTER}`,
        task: `Rewrite the message in the Draft block shorter: at most ${SHORTER_MAX_WORDS} words. Keep only what it already says; add nothing.`,
        data: [{ label: 'Draft', text: prev.draft }],
      };
    }
    const g = await gatherClientUpdate(ctx);
    if (g.stale) return { system: '', task: '', data: [], fixedText: joinStored(SAFE_LINE, []) };
    return {
      system: style === 'shorter' ? `${clientUpdateSystem(mode)}\n${GUIDES.SHORTER}` : clientUpdateSystem(mode),
      task: clientUpdateTask(mode, style),
      data: [...g.sources.map((s) => ({ label: s.label, text: s.text })), await writerBlock(ctx)],
      maxOutputTokens: 400,
    };
  },
  async finish(text, ctx) {
    const { shorterOf, style } = clientUpdateInput.parse(ctx.input ?? {});
    let allowed: string;
    let refs: { kind: SourceKind; id: string }[];
    if (shorterOf) {
      const prev = await previous(ctx, shorterOf);
      allowed = prev.draft;
      refs = prev.refs;
    } else {
      const g = await gatherClientUpdate(ctx);
      allowed = g.sources.map((s) => s.text).join('\n');
      refs = g.sources.map((s) => ({ kind: s.kind, id: s.id }));
    }
    const body = text
      .split('\n')
      .filter((l) => !l.trim().toLowerCase().startsWith(SOURCES.toLowerCase()))
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const checked = checkFacts(capWords(body, shorterOf || style === 'shorter' ? SHORTER_MAX_WORDS : CLIENT_UPDATE_MAX_WORDS), allowed);
    return joinStored(checked.text || SAFE_LINE, refs);
  },
  async view(text, ctx) {
    const { draft, refs } = splitStored(text);
    const projectId = ctx.projectId;
    const itemIds = refs.filter((r) => r.kind !== 'ticket').map((r) => r.id);
    const ticketIds = refs.filter((r) => r.kind === 'ticket').map((r) => r.id);
    const [items, tickets] = projectId
      ? await Promise.all([
          itemIds.length ? ctx.db.workItem.findMany({ where: { id: { in: itemIds }, projectId }, select: { id: true, createdAt: true } }) : [],
          ticketIds.length ? ctx.db.ticket.findMany({ where: { id: { in: ticketIds }, projectId }, select: { id: true, type: true, openedAt: true } }) : [],
        ])
      : [[], []];
    const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Dhaka' });
    const itemAt = new Map(items.map((i) => [i.id, i.createdAt]));
    const ticketType = new Map(tickets.map((t) => [t.id, t.type]));
    const KIND_LABEL: Record<SourceKind, string> = { log: 'Daily log', meeting: 'Meeting notes', update: 'Last client update', ticket: 'Open ticket' };
    const sources = refs.flatMap((r): { kind: SourceKind; id: string; label: string }[] => {
      if (r.kind === 'ticket') {
        const t = ticketType.get(r.id);
        return t ? [{ kind: r.kind, id: r.id, label: `${KIND_LABEL.ticket} · ${TICKET_NAME[t] ?? t}` }] : [];
      }
      const at = itemAt.get(r.id);
      return at ? [{ kind: r.kind, id: r.id, label: `${KIND_LABEL[r.kind]} · ${day(at)}` }] : [];
    });
    const count = (m: string) => draft.split(m).length - 1;
    // ADR 0141: one source line, the newest item the draft was written from.
    const dated = [
      ...refs.filter((r) => r.kind !== 'ticket' && itemAt.has(r.id)).map((r) => ({ label: KIND_LABEL[r.kind], at: itemAt.get(r.id)! })),
      ...tickets.map((t) => ({ label: KIND_LABEL.ticket, at: t.openedAt })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    const source = dated[0] ? { label: dated[0].label, at: dated[0].at.toISOString() } : { label: 'No recent daily log', at: null };
    return {
      text: draft,
      sources,
      source,
      flagged: { dates: count(DATE_REMOVED), prices: count(PRICE_REMOVED), features: count(FEATURE_FLAG) },
      safeLine: draft === SAFE_LINE,
    };
  },
});
