import { z } from 'zod';
import type { Prisma } from '../../../../generated/prisma/client';
import { ancestorsOf, isWriter } from '../../../authz/rules';
import type { Actor, OrgTree } from '../../../authz/types';
import { features } from '../../../config/features';
import { enqueueWithData } from '../../../lib/jobQueue';
import { prisma } from '../../../lib/prisma';
import { isAwayBackupToday } from '../../OpsTeam/opsTeam.service';
import { opsLeadsOf, opsTeamOf } from '../../Ticket/ticket.owner';
import { opsTeam } from '../../Work/work.assign';
import { AI_DRAFT_LABEL, AI_RUN_QUEUE, type AiRunJob } from '../ai.service';
import type { AiData } from '../ai.privacy';
import { getAiProvider } from '../ai.provider';
import { registerAiFeature } from '../ai.registry';
import { checkAiGate } from '../ai.settings';
import { normaliseOrderKey } from '../../Sync/kam.mirror';

// T-313 / ADR 0063 §9 item 3, spec Part 6 and Part 8: the new order summary for the Ops Lead. What the client wants,
// the budget and what is missing, from that one order's fields and the KAM sheet rows the portal holds for it.
// The instruction sheet link is never opened (only "given" or "missing" is said).
//
// Runs: once per new order after the commit (queueOrderSummaries, called by work.orderSync), under the team Lead's
// name; and "Summarise" by hand through POST /ai/runs, for the Lead, the Lead's backup today and the Managers above.
// Shown: on the Ops desk New orders rows, to the same people only, and only while AI is set up.

export const ORDER_SUMMARY = 'orderSummary';
const inputSchema = z.object({ orderId: z.string().uuid() }).strict();
const MAX_KAM_ROWS = 20;
const MAX_CELL = 2000;

const orderIdOf = (input: unknown): string | null => {
  const id = (input as { orderId?: unknown } | null)?.orderId;
  return typeof id === 'string' ? id : null;
};

/** The Lead (Head) of the order's Ops team, a Head or Manager of a unit above it, or the Lead's backup standing in today. */
export const canSeeOrderSummary = (actor: Actor, tree: OrgTree, teamId: string | null, standInTeams: ReadonlySet<string>): boolean => {
  if (!teamId || !opsTeam(tree, teamId) || !isWriter(actor)) return false;
  if (standInTeams.has(teamId)) return true;
  const above = new Set(ancestorsOf(tree, teamId).filter((u) => u.id !== teamId).map((u) => u.id));
  return actor.memberships.some(
    (m) => (m.position === 'HEAD' && m.unitId === teamId) || ((m.position === 'HEAD' || m.position === 'MANAGER') && above.has(m.unitId)),
  );
};

const orderTeamSelect = { id: true, projectId: true, deliveredByTeamId: true, project: { select: { teamId: true } } } satisfies Prisma.OrderSelect;

const money = (cents: bigint | null) => (cents === null ? null : `$${(Number(cents) / 100).toFixed(2)}`);
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

const cellText = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  return s.trim().slice(0, MAX_CELL);
};

registerAiFeature({
  name: ORDER_SUMMARY,
  needsProject: true,
  inputSchema,
  async canRun(actor, tree, input, projectId) {
    const orderId = orderIdOf(input);
    if (!orderId || !projectId) return false;
    const o = await prisma.order.findFirst({ where: { id: orderId, projectId }, select: orderTeamSelect });
    if (!o) return false;
    const team = opsTeamOf({ order: o, project: o.project });
    if (!team) return false;
    const standIn = (await isAwayBackupToday(actor.id, team)) ? new Set([team]) : new Set<string>();
    return canSeeOrderSummary(actor, tree, team, standIn);
  },
  async build(ctx) {
    const orderId = orderIdOf(ctx.input);
    if (!orderId || !ctx.projectId) throw new Error('order summary needs an order');
    // Only this order of this project (ADR 0063 §5).
    const o = await ctx.db.order.findFirst({
      where: { id: orderId, projectId: ctx.projectId },
      select: {
        orderKey: true,
        orderNumber: true,
        startDate: true,
        deadlineAt: true,
        valueCents: true,
        instructionUrl: true,
        deliveredBy: true,
        kamStatus: true,
        project: {
          select: {
            projectKey: true,
            profileName: true,
            clientUserId: true,
            category: true,
            instructionUrl: true,
            totalValueCents: true,
            // ADR 0142: the summary may name every Operation team of the project, the main team first.
            team: { select: { name: true } },
            extraTeams: { orderBy: { createdAt: 'asc' }, select: { team: { select: { name: true } } } },
          },
        },
      },
    });
    if (!o) throw new Error('order not found');
    const p = o.project;
    const rows = await ctx.db.kamRow.findMany({
      where: { orderKey: normaliseOrderKey(o.orderKey), projectKey: p.projectKey },
      orderBy: [{ lastSeenAt: 'desc' }, { sheetRow: 'asc' }],
      take: MAX_KAM_ROWS,
      select: { values: true },
    });
    const hasSheet = Boolean(o.instructionUrl ?? p.instructionUrl);
    const teams = p.team ? [`${p.team.name} (main)`, ...p.extraTeams.map((t) => t.team.name).filter((n) => n !== p.team?.name)].join(', ') : null;
    const fields: [string, string | null][] = [
      ['Order number', o.orderNumber],
      ['Client', p.clientUserId],
      ['Profile', p.profileName],
      ['Category', p.category],
      ['Operation teams', teams],
      ['Start date', day(o.startDate)],
      ['KAM deadline', o.deadlineAt ? o.deadlineAt.toISOString() : null],
      ['Order value', money(o.valueCents)],
      ['Total project value', money(p.totalValueCents)],
      ['Delivered By', o.deliveredBy],
      ['KAM status', o.kamStatus],
      ['Instruction sheet', hasSheet ? 'a link is given (not opened)' : null],
    ];
    const empty = fields.filter(([, v]) => !v).map(([k]) => k);
    const data: AiData[] = [
      { label: 'Order', text: [...fields.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`), `Empty in the portal: ${empty.length ? empty.join(', ') : 'none'}`].join('\n') },
    ];
    const sheet = rows
      .map((r, i) => {
        const cells = Object.entries((r.values ?? {}) as Record<string, unknown>)
          .map(([k, v]) => [k, cellText(v)] as const)
          .filter(([, v]) => v);
        return cells.length ? `Row ${i + 1}\n${cells.map(([k, v]) => `${k}: ${v}`).join('\n')}` : '';
      })
      .filter(Boolean);
    if (sheet.length) data.push({ label: 'KAM sheet rows for this order', text: sheet.join('\n\n') });
    return {
      system:
        'You help an Operation team Lead understand a new order before assigning it. Use only the data given. ' +
        'Never invent requirements, prices, dates or features; when something is not in the data, say it is not stated.',
      task:
        'Write three short parts, each starting on its own line with its label: "Wants:" (what the client wants, 1-3 sentences), ' +
        '"Budget:" (the order value and anything said about money), "Missing:" (what the Lead still needs before work can start, ' +
        'such as empty fields or unclear requirements). Keep it under 120 words.',
      data,
      maxOutputTokens: 400,
    };
  },
});

/**
 * After the commit of new orders: queues one summary per order, under its team Lead's name. Does nothing when AI is
 * not set up, off or capped, when the order has no team Lead, or when the order already has a summary. Never throws.
 */
export const queueOrderSummaries = async (orderIds: readonly string[], now: Date = new Date()): Promise<void> => {
  try {
    // T-337: no background summaries while FEATURE_AI is off.
    if (orderIds.length === 0 || !features.ai) return;
    if (!(await checkAiGate(prisma, now)).ok) return;
    const orders = await prisma.order.findMany({ where: { id: { in: [...orderIds] }, opsStage: { not: 'DONE' } }, select: orderTeamSelect });
    const teamOf = new Map(orders.map((o) => [o.id, opsTeamOf({ order: o, project: o.project })]));
    const leads = await opsLeadsOf(prisma, [...new Set([...teamOf.values()].filter((t): t is string => !!t))], now);
    for (const o of orders) {
      const team = teamOf.get(o.id);
      const lead = team ? leads.get(team) : undefined;
      if (!lead) continue;
      const done = await prisma.aiResult.findFirst({ where: { feature: ORDER_SUMMARY, projectId: o.projectId, input: { path: ['orderId'], equals: o.id } }, select: { id: true } });
      if (done) continue;
      const row = await prisma.aiResult.create({ data: { userId: lead.id, projectId: o.projectId, feature: ORDER_SUMMARY, input: { orderId: o.id } }, select: { id: true } });
      try {
        await enqueueWithData(AI_RUN_QUEUE, { resultId: row.id } satisfies AiRunJob, { retryLimit: 0, retryDelay: 0, retryBackoff: false });
      } catch {
        await prisma.aiResult.update({ where: { id: row.id }, data: { status: 'FAILED', finishedAt: new Date() } });
      }
    }
  } catch (err) {
    console.error('Queueing the new order summary failed', (err as Error).name);
  }
};

export type OrderSummaryView = { resultId: string; label: string; text: string | null; writing: boolean; createdAt: Date } | null;

/**
 * The `aiSummary` field of the Ops desk New orders rows: only for rows the caller may see a summary of, and only while
 * AI is set up. A row the caller may see but with no summary yet gets null. The latest finished draft wins;
 * `writing` says a newer run is still going.
 */
export const orderSummariesFor = async (
  actor: Actor,
  tree: OrgTree,
  rows: readonly { orderId: string; projectId: string; teamId: string | null }[],
  standInTeams: readonly string[],
): Promise<Map<string, OrderSummaryView>> => {
  const out = new Map<string, OrderSummaryView>();
  if (!features.ai || !getAiProvider()) return out;
  const standIn = new Set(standInTeams);
  const visible = rows.filter((r) => canSeeOrderSummary(actor, tree, r.teamId, standIn));
  if (visible.length === 0) return out;
  const results = await prisma.aiResult.findMany({
    where: { feature: ORDER_SUMMARY, projectId: { in: [...new Set(visible.map((r) => r.projectId))] }, status: { in: ['OK', 'PENDING'] } },
    orderBy: { createdAt: 'desc' },
    take: 1000,
    select: { id: true, status: true, text: true, input: true, createdAt: true },
  });
  for (const r of visible) {
    const mine = results.filter((x) => orderIdOf(x.input) === r.orderId);
    const ok = mine.find((x) => x.status === 'OK');
    const pending = mine.find((x) => x.status === 'PENDING' && (!ok || x.createdAt > ok.createdAt));
    const show = ok ?? pending;
    out.set(r.orderId, show ? { resultId: show.id, label: AI_DRAFT_LABEL, text: ok ? ok.text : null, writing: Boolean(pending), createdAt: show.createdAt } : null);
  }
  return out;
};
