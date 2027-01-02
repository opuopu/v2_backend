import type { Request } from 'express';
import { z } from 'zod';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { teamPartOf } from '../Sync/kam.row';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { readCurrentTab } from '../Work/work.kamImport';
import { teamChoices } from '../Work/work.team';
import { callerOf, flowCtx, lineOfTeam } from './flow.scope';
import { choicesFor, loadOrder, mayAssignTeam, ORDER_NOT_FOUND, TEAM_NOT_ALLOWED } from './flow.team';

// 2026-12-30: GET /flow/orders/:orderId/sheet-team. When the "Choose team" dialog opens, the order's Delivered By is
// read again from the KAM sheet (the same reader as the sync: one read of the current tab), and matched to a team:
//   empty    the cell is blank;
//   own      it names one of the caller's choices (Super Admin: any team);
//   other    it names a portal team that is not among the caller's choices: `team`, and `manager` (the Head and Deputy
//            names of that team's service line);
//   unknown  it names no portal team; `closest` is one of the caller's teams only when exactly one clearly matches.
// A Delivered By text names a team as the sync reads it: an explicit mapping (Team aliases) first, else the part before
// the first "|" equal to a team name, ignoring case and extra spaces. A name two teams share names none.
// "Clearly matches" (closest): with both sides in lower case and only letters and digits kept, one contains the other
// (3 characters or more), or they differ by at most one edit per 5 characters of the team name (at least 1).
// When the sheet cannot be read (Google error or limit, no current tab, the order from another tab, the row not
// found), the answer uses the value of the last sync (`source: 'lastSync'`); it never fails for that.

export type SheetTeamMatch = 'empty' | 'own' | 'other' | 'unknown';
export type SheetTeam = {
  source: 'sheet' | 'lastSync';
  text: string | null;
  sheetRow: number | null;
  match: SheetTeamMatch;
  team: { id: string; name: string } | null;
  manager: string | null;
  closest: { id: string; name: string } | null;
};

const keyOf = (s: string) => s.replace(/[#\s]/g, '').toUpperCase();
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const editDistance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
};

/** The one team of `teams` the text clearly means, or null (none, or more than one). */
export const closestTeam = <T extends { name: string }>(text: string, teams: T[]): T | null => {
  const t = squash(teamPartOf(text));
  if (!t) return null;
  const hits = teams.filter((team) => {
    const n = squash(team.name);
    if (!n) return false;
    if (t.length >= 3 && n.length >= 3 && (t.includes(n) || n.includes(t))) return true;
    return editDistance(t, n) <= Math.max(1, Math.floor(n.length / 5));
  });
  return hits.length === 1 ? hits[0] : null;
};

type OrderForSheet = { sourceId: string | null; sheetRow: number | null; orderNumber: string | null };

/** The order's Delivered By read from the sheet now, or null when it cannot be read. */
const freshCell = async (o: OrderForSheet): Promise<{ text: string | null; sheetRow: number } | null> => {
  try {
    const tab = await readCurrentTab();
    if (o.sourceId && o.sourceId !== tab.source.id) return null;
    const { deliveredBy, orderNumber } = tab.headers.columns.optional;
    if (deliveredBy === undefined) return null;
    const want = o.orderNumber ? keyOf(o.orderNumber) : null;
    const matches = (row: string[] | undefined) => !!row && (!want || orderNumber === undefined || keyOf(row[orderNumber] ?? '') === want);
    let at = o.sheetRow !== null && o.sheetRow > 1 && matches(tab.rows[o.sheetRow - 1]) ? o.sheetRow : null;
    // The row moved: find the order by its number.
    if (at === null && want && orderNumber !== undefined) {
      const i = tab.rows.findIndex((row, idx) => idx > 0 && keyOf(row[orderNumber] ?? '') === want);
      at = i > 0 ? i + 1 : null;
    }
    if (at === null) return null;
    return { text: tab.rows[at - 1][deliveredBy]?.trim() || null, sheetRow: at };
  } catch {
    return null;
  }
};

/** The portal team a Delivered By text names, as the sync reads it; null for none or a name two teams share. */
const namedTeam = async (tree: OrgTree, text: string): Promise<{ id: string; name: string } | null> => {
  const teams = await teamChoices(tree);
  const alias = await prisma.teamAlias.findUnique({ where: { text: normaliseAliasText(text) }, select: { teamId: true } });
  const byAlias = alias ? teams.find((t) => t.id === alias.teamId) : undefined;
  if (byAlias) return { id: byAlias.id, name: byAlias.name };
  const part = teamPartOf(text);
  const same = teams.filter((t) => normaliseAliasText(t.name) === part);
  return same.length === 1 ? { id: same[0].id, name: same[0].name } : null;
};

/** The Head and Deputy names of the team's service line, or null. */
const managersOf = async (tree: OrgTree, teamId: string): Promise<string | null> => {
  const line = lineOfTeam(tree, teamId);
  if (!line) return null;
  const rows = await prisma.membership.findMany({
    where: { unitId: line, position: { in: ['HEAD', 'DEPUTY'] }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: { user: { select: { fullName: true } } },
  });
  const names = [...new Set(rows.map((r) => r.user.fullName))];
  return names.length ? names.join(', ') : null;
};

export const sheetTeam = async (actor: Actor, tree: OrgTree, orderId: string): Promise<SheetTeam> => {
  const ctx = await flowCtx(actor, tree);
  const o = await loadOrder(ctx, orderId);
  if (!(await mayAssignTeam(ctx, o))) throw new AppError(403, TEAM_NOT_ALLOWED);
  const order = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { sourceId: true, sheetRow: true, orderNumber: true, deliveredBy: true } });
  const fresh = await freshCell(order);
  const text = fresh ? fresh.text : order.deliveredBy?.trim() || null;
  const base = { source: fresh ? ('sheet' as const) : ('lastSync' as const), text, sheetRow: fresh ? fresh.sheetRow : order.sheetRow, team: null, manager: null, closest: null };
  if (!text) return { ...base, match: 'empty' };
  // ADR 0157: the pick list holds every team; the hint still tells the caller's own teams from another Manager's.
  const choices = (await choicesFor(ctx, o)).filter((c) => ctx.actor.systemRole === 'SUPER_ADMIN' || ctx.scope.opsManagedTeams.has(c.id));
  const team = await namedTeam(tree, text);
  if (team && choices.some((c) => c.id === team.id)) return { ...base, match: 'own', team };
  if (team) return { ...base, match: 'other', team, manager: await managersOf(tree, team.id) };
  const closest = closestTeam(text, choices);
  return { ...base, match: 'unknown', closest: closest ? { id: closest.id, name: closest.name } : null };
};

/** GET /flow/orders/:orderId/sheet-team */
export const sheetTeamHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const id = z.string().uuid().safeParse(req.params.orderId);
  if (!id.success) throw new AppError(404, ORDER_NOT_FOUND);
  sendResponse(res, { statusCode: 200, success: true, message: 'Delivered By in the KAM sheet', data: await sheetTeam(actor, tree, id.data) });
});
