import type { Request } from 'express';
import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import { extraTeamWhere } from '../Work/work.access';
import { callerOf, flowCtx, teamOrderWhere, type FlowCtx } from './flow.scope';

// The Team and Member filters of the Orders page (GET /flow/order-filters, and the teamId / assigneeId of GET /flow/orders).
//   - Super Admin, Viewer: every Operation team and its people.
//   - Operations Manager: the teams under their own service lines; a Team Leader: their own team (or the one they stand in for).
//   - Anyone else: no team. A team or person outside this is refused with 403, never quietly widened.

export const FILTER_TEAM_NOT_YOURS = 'You can filter only by your own teams.';
export const FILTER_MEMBER_NOT_YOURS = 'You can filter only by people of your own teams.';

const opsTeamsOf = (tree: OrgTree): string[] => [...tree.values()].filter((n) => n.type === 'TEAM' && n.isActive && departmentKindOf(tree, n.id) === 'OPERATION').map((n) => n.id);

/** The teams the caller may filter by; null means every team (Super Admin, Viewer). */
export const filterTeamsOf = (ctx: FlowCtx): string[] | null => {
  if (ctx.scope.all) return null;
  const ids = new Set([...ctx.scope.opsManagedTeams, ...ctx.boardTeams]);
  if (ctx.scope.bdtTeam) ids.delete(ctx.scope.bdtTeam);
  return [...ids];
};

/** Refuses a team or person outside the caller's teams. A person may always filter by themselves. */
export const checkOrderFilters = async (ctx: FlowCtx, q: { teamId?: string; assigneeId?: string }): Promise<void> => {
  const teams = filterTeamsOf(ctx);
  if (!teams) return;
  if (q.teamId && !teams.includes(q.teamId)) throw new AppError(403, FILTER_TEAM_NOT_YOURS);
  if (q.assigneeId && q.assigneeId !== ctx.actor.id) {
    const hit = teams.length ? await prisma.membership.findFirst({ where: { userId: q.assigneeId, unitId: { in: teams } }, select: { id: true } }) : null;
    if (!hit) throw new AppError(403, FILTER_MEMBER_NOT_YOURS);
  }
};

/** One team's orders: the order's Delivered By team, else the project's team (the board rule), or an extra team of the project (ADR 0142). */
export const teamFilterWhere = (teamId: string): Prisma.OrderWhereInput => ({ OR: [teamOrderWhere([teamId]), { project: extraTeamWhere([teamId]) }] });

export type FilterChoices = { teams: { id: string; name: string }[]; members: { id: string; name: string; teamIds: string[] }[] };

export const orderFilterChoices = async (actor: Actor, tree: OrgTree): Promise<FilterChoices> => {
  const ctx = await flowCtx(actor, tree);
  const own = filterTeamsOf(ctx);
  const teamIds = (own ?? opsTeamsOf(tree)).filter((id) => tree.get(id)?.isActive);
  if (teamIds.length === 0) return { teams: [], members: [] };
  const [units, people] = await Promise.all([
    prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.membership.findMany({ where: { unitId: { in: teamIds }, user: { deletedAt: null } }, select: { unitId: true, user: { select: { id: true, fullName: true } } } }),
  ]);
  const members = new Map<string, FilterChoices['members'][number]>();
  for (const m of people) {
    const row = members.get(m.user.id);
    if (row) row.teamIds.push(m.unitId);
    else members.set(m.user.id, { id: m.user.id, name: m.user.fullName, teamIds: [m.unitId] });
  }
  return { teams: units, members: [...members.values()].sort((a, b) => a.name.localeCompare(b.name)) };
};

/** GET /flow/order-filters: `{ teams: [{ id, name }], members: [{ id, name, teamIds }] }`, both empty for a role with no filter. */
export const orderFiltersHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  res.status(200).json({ success: true, message: 'Order filters', data: await orderFilterChoices(actor, tree) });
});
