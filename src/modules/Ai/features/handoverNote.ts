import { z } from 'zod';
import { getOrgTree } from '../../../authz/orgTree';
import { features } from '../../../config/features';
import type { Actor } from '../../../authz/types';
import { TICKET_NAME } from '../../Ticket/ticket.constant';
import type { AiData } from '../ai.privacy';
import { registerAiFeature } from '../ai.registry';
import { prisma } from '../../../lib/prisma';
import { notHeldWhere } from '../../Work/work.qcgate';
import { AI_DRAFT_LABEL, startAiRun } from '../ai.service';

// T-312 / ADR 0063 §5, §9 item 2: the handover note at Start shift and Take over. Only the profiles the person is
// taking go in, and only what a holder of them sees: open Sales tickets, updates due, and the next 24 hours of
// meetings, per profile. The build runs in the worker and re-reads the holds, so a profile released (or never held)
// by then is left out. When AI is off, capped or not set up nothing is queued and the plain count stays.

export const HANDOVER_FEATURE = 'handoverNote';
const MAX_PROFILES = 20;
const MAX_LINES = 15;
const MEETING_WINDOW_MS = 24 * 60 * 60 * 1000;

const inputSchema = z.object({ profileIds: z.array(z.string().uuid()).min(1).max(MAX_PROFILES) }).strict();

const timeFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
const when = (d: Date): string => timeFormat.format(d);
const short = (s: string, n = 200): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const projectLabel = (p: { name: string; clientUserId: string }): string => short(p.name || p.clientUserId, 80);
const section = (title: string, lines: string[]): string =>
  `${title} (${lines.length}):\n${lines.length ? lines.slice(0, MAX_LINES).map((l) => `- ${l}`).join('\n') + (lines.length > MAX_LINES ? `\n- and ${lines.length - MAX_LINES} more` : '') : '- none'}`;

const SYSTEM =
  'You write a shift handover note for a Sales member who has just taken some Fiverr profiles. ' +
  'For each profile write the profile name on its own line, then at most three short lines: open tickets, updates due, meetings today. ' +
  'Say what needs doing first. Use only the data given; never invent orders, dates, names or numbers. ' +
  'If a profile has nothing open, write "Nothing open." under its name. Keep the whole note under 120 words.';

registerAiFeature({
  name: HANDOVER_FEATURE,
  needsProject: false,
  inputSchema,
  async build(ctx) {
    const { profileIds } = inputSchema.parse(ctx.input);
    const now = new Date();
    // Only profiles this person holds now: a direct /ai/runs call with other ids gets nothing from them.
    const holds = await ctx.db.profileHold.findMany({
      where: { userId: ctx.userId, endedAt: null, profileId: { in: profileIds } },
      select: { profileId: true, profile: { select: { name: true } } },
      orderBy: { profile: { name: 'asc' } },
    });
    if (holds.length === 0) throw new Error('no held profiles');
    const ids = holds.map((h) => h.profileId);
    const projectSelect = { select: { name: true, clientUserId: true, profileId: true } } as const;
    const [tickets, requests, meetings] = await Promise.all([
      ctx.db.ticket.findMany({
        where: { profileId: { in: ids }, ownerSide: 'SALES', status: 'OPEN' },
        select: { profileId: true, type: true, openedAt: true, dueAt: true, project: projectSelect },
        orderBy: { openedAt: 'asc' },
      }),
      ctx.db.workItem.findMany({
        where: { fromSide: 'OPERATION', status: { in: ['NEW', 'ACKNOWLEDGED'] }, cancelledAt: null, ...notHeldWhere, project: { profileId: { in: ids } } },
        select: { body: true, createdAt: true, project: projectSelect },
        orderBy: { createdAt: 'asc' },
      }),
      ctx.db.updateMeeting.findMany({
        where: { cancelledAt: null, scheduledAt: { gte: now, lt: new Date(now.getTime() + MEETING_WINDOW_MS) }, project: { profileId: { in: ids } } },
        select: { scheduledAt: true, note: true, project: projectSelect },
        orderBy: { scheduledAt: 'asc' },
      }),
    ]);
    const data: AiData[] = holds.map((h) => {
      const pid = h.profileId;
      const mine = tickets.filter((t) => t.profileId === pid);
      const ticketLine = (t: (typeof mine)[number]) =>
        `${TICKET_NAME[t.type] ?? t.type} · ${projectLabel(t.project)} · open since ${when(t.openedAt)}${t.dueAt ? ` · next reminder ${when(t.dueAt)}` : ''}`;
      const due = [
        ...mine.filter((t) => t.type === 'CLIENT_UPDATE_DUE').map(ticketLine),
        ...requests.filter((r) => r.project.profileId === pid).map((r) => `Operation asked · ${projectLabel(r.project)} · ${when(r.createdAt)} · ${short(r.body)}`),
      ];
      const text = [
        `Profile: ${h.profile.name}`,
        section('Open tickets', mine.filter((t) => t.type !== 'CLIENT_UPDATE_DUE').map(ticketLine)),
        section('Updates due', due),
        section(
          'Meetings in the next 24 hours',
          meetings.filter((m) => m.project?.profileId === pid).map((m) => `${when(m.scheduledAt)} · ${projectLabel(m.project!)}${m.note ? ` · ${short(m.note, 120)}` : ''}`),
        ),
      ].join('\n');
      return { label: `Profile ${h.profile.name}`, text };
    });
    return { system: SYSTEM, task: 'Write the handover note, one short block per profile.', data, maxOutputTokens: 400 };
  },
});

export type HandoverNoteRef = { resultId: string; status: string; label: string } | null;

/**
 * Queues the note for the profiles just taken. Never throws: when AI is off, capped, not set up, rate-limited or the
 * queue is down it returns null and the Start shift screen keeps the plain count. Only checks and one insert run here.
 */
export const queueHandoverNote = async (actor: Actor, profileIds: string[]): Promise<HandoverNoteRef> => {
  // T-337: nothing is queued while FEATURE_AI is off.
  if (profileIds.length === 0 || !features.ai) return null;
  try {
    return await startAiRun(actor, await getOrgTree(), { feature: HANDOVER_FEATURE, input: { profileIds: profileIds.slice(0, MAX_PROFILES) } });
  } catch {
    return null;
  }
};

/**
 * T-331: the newest handover note this person asked for since `since` (the start of their open shift), so the Sales
 * dashboard can show it again after a reload. Only the person's own rows are read; null when there is none.
 */
export const latestHandoverNote = async (userId: string, since: Date): Promise<HandoverNoteRef> => {
  if (!features.ai) return null;
  const row = await prisma.aiResult.findFirst({
    where: { userId, feature: HANDOVER_FEATURE, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true },
  });
  return row ? { resultId: row.id, status: row.status, label: AI_DRAFT_LABEL } : null;
};
