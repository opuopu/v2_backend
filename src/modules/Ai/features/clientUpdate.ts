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

// T-310 / ADR 0063 §9 item 1, spec Part 8 item 1: the client update draft, for Sales of the project's profile only
// (the holder, or a Lead or Manager of that Sales team). The prompt reads only the asked project's current order: the
// last daily logs, the last meeting notes, the open tickets and the last client update. With no daily log in the last
// 48 hours (or no current order) the safe line is stored and the model is never called. The model is told never to
// add dates, prices or features; `finish` also replaces any date or money amount it wrote that is not in the sources
// with a visible marker, and appends the source ids. "Shorter" re-runs from the asker's previous result only.

export const CLIENT_UPDATE = 'clientUpdate';
export const SAFE_LINE = 'The team will share a detailed update tomorrow morning.';
export const DATE_REMOVED = '[date removed]';
export const PRICE_REMOVED = '[price removed]';
export const SOURCES = 'Sources:';
const STALE_MS = 48 * 3_600_000;
const LOGS = 3;
const MEETINGS = 2;
const BODY_MAX = 1000;

export const clientUpdateInput = z.object({ shorterOf: z.string().uuid().optional() }).strict();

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

/** Keeps at most `max` sentences. */
const sentences = (text: string, max: number) => {
  const parts = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/);
  return parts.slice(0, max).join(' ');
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

const SYSTEM =
  'You draft a short progress update that a Sales person may send to a client about their order. ' +
  'Use only the facts in the data. Write plain, friendly, professional sentences with no greeting and no sign-off. ' +
  'Never promise or mention any date, deadline, time, price, amount, discount or new feature that is not written in the data; when unsure, leave it out. ' +
  'Do not name staff, teams, tickets or internal tools; describe the work and what is needed from the client, if anything.';

registerAiFeature({
  name: CLIENT_UPDATE,
  needsProject: true,
  inputSchema: clientUpdateInput,
  async canRun(actor, tree, _input, projectId) {
    return !!projectId && !!(await clientUpdateAccess(prisma, actor, tree, projectId));
  },
  async build(ctx) {
    await requireAccess(ctx);
    const { shorterOf } = clientUpdateInput.parse(ctx.input ?? {});
    if (shorterOf) {
      const prev = await previous(ctx, shorterOf);
      if (prev.draft === SAFE_LINE) return { system: '', task: '', data: [], fixedText: joinStored(SAFE_LINE, prev.refs) };
      return {
        system: SYSTEM,
        task: 'Rewrite the draft in the Draft block shorter: at most 2 sentences. Keep only what it already says; add nothing.',
        data: [{ label: 'Draft', text: prev.draft }],
      };
    }
    const g = await gatherClientUpdate(ctx);
    if (g.stale) return { system: '', task: '', data: [], fixedText: joinStored(SAFE_LINE, []) };
    return {
      system: SYSTEM,
      task: 'Write the client update in 2 to 4 sentences from the blocks above.',
      data: g.sources.map((s) => ({ label: s.label, text: s.text })),
    };
  },
  async finish(text, ctx) {
    const { shorterOf } = clientUpdateInput.parse(ctx.input ?? {});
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
      .join(' ');
    const checked = checkFacts(sentences(body, shorterOf ? 2 : 4), allowed);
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
          ticketIds.length ? ctx.db.ticket.findMany({ where: { id: { in: ticketIds }, projectId }, select: { id: true, type: true } }) : [],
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
    return { text: draft, sources, flagged: { dates: count(DATE_REMOVED), prices: count(PRICE_REMOVED) }, safeLine: draft === SAFE_LINE };
  },
});
