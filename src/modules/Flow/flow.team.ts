import type { Request } from 'express';
import { z } from 'zod';
import { isWriter } from '../../authz/rules';
import { isBdtProject } from '../Work/work.access';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { changeExtraTeams, extraTeamsOf, type TeamRef } from '../Work/work.extraTeams';
import { changeTeam, teamChoices } from '../Work/work.team';
import { teamOf } from './flow.rows';
import { callerOf, flowCtx, type FlowCtx } from './flow.scope';
import { alreadyGiven } from './flow.needsTeam';
import { isOpen, NO_TEAM_WHERE } from './flow.step';

// ADR 0102: "Assign a team" (GET /flow/team-choices?orderId=, POST /flow/orders/:orderId/team).
//
// Who: the Super Admin, or the Operations Manager above the order's team. While the order has no team: an Operations
// Manager whose service line is the order's one line (flow.scope.ts); a service that maps to no line or to several is
// the Super Admin's alone (2026-12-30). A Manager picks any active Operation team (ADR 0157).
// Team Leaders, members, Sales and Viewers never.
//
// The change itself is the change-team action (work.team.ts, ADR 0106), for this order only. The project type is saved
// on the order after it.
//
// ADR 0142: several teams may be ticked. The first is the main team (Project.teamId, the path above); the others are
// extra teams of the same thread (work.extraTeams.ts). Only teams among the caller's choices are added or removed.

export const ORDER_NOT_FOUND = 'Order not found';
export const TEAM_NOT_ALLOWED = 'Only the Operations Manager of this service line can assign a team.';
export const TEAM_NOT_YOURS = 'Pick one of your own teams.';
export const ORDER_CLOSED = 'This order is closed.';
export const TYPE_NOT_FOUND = 'Project type not found';
export const TEAM_NOT_REMOVABLE = "Only this team's Manager can remove it.";
export const CONFIRM_MAIN_CHANGE = 'Confirm the main team change';

const orderSelect = {
  id: true,
  projectId: true,
  kamStatus: true,
  opsStage: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  projectTypeId: true,
  project: { select: { teamId: true, serviceLineId: true, category: true, currentOrderId: true, extraTeams: { select: { teamId: true } } } },
} as const;

/**
 * The order, when the caller may open its project; 404 otherwise, as for an id that does not exist. 2026-12-30: an
 * Operations Manager asking for an order that needs a team outside their service line gets 403.
 */
export const loadOrder = async (ctx: FlowCtx, orderId: string) => {
  const o = await prisma.order.findFirst({ where: { AND: [{ id: orderId }, ctx.scopeWhere] }, select: orderSelect });
  if (o) return o;
  if (ctx.scope.opsManager && (await prisma.order.count({ where: { AND: [{ id: orderId }, NO_TEAM_WHERE] } }))) throw new AppError(403, TEAM_NOT_ALLOWED);
  throw new AppError(404, ORDER_NOT_FOUND);
};

/** Whether the caller may give this order a team. Checked on the server for the choices, the action and the page flag. */
export const mayAssignTeam = async (ctx: FlowCtx, o: { deliveredByTeamId: string | null; deliveredBy: string | null; project: { teamId: string | null; serviceLineId: string | null; category: string | null } }): Promise<boolean> => {
  const teamId = teamOf(o);
  // ADR 0104: a BDT order never goes to an Operation team.
  if (!isWriter(ctx.actor) || isBdtProject(ctx.scope, { teamId })) return false;
  if (ctx.actor.systemRole === 'SUPER_ADMIN') return true;
  if (teamId) return ctx.scope.opsManagedTeams.has(teamId);
  if (!ctx.scope.opsManager) return false;
  // ADR 0106: several Managers may share a line; any of them gives the team. 2026-12-30: a service that maps to no
  // line, or to more than one, is the Super Admin's alone.
  const line = (await ctx.matcher()).lineOf(o.project);
  return !!line && ctx.lines.includes(line);
};

/**
 * The teams the caller may pick for this order: every active Operation team, for the Super Admin and for any Operations
 * Manager who may give the order a team (ADR 0157, was only their own lines' teams). The list and assignTeam both use it.
 */
export const choicesFor = async (_ctx: FlowCtx, _o: Parameters<typeof mayAssignTeam>[1]) => (await teamChoices(_ctx.tree)).map((t) => ({ ...t, line: null as string | null }));

/** ADR 0157: an extra team is removed only by the Super Admin or a Manager above that team, never by another Manager who added it. */
export const mayRemoveTeam = (ctx: FlowCtx, teamId: string): boolean => ctx.actor.systemRole === 'SUPER_ADMIN' || ctx.scope.opsManagedTeams.has(teamId);

export const teamChoicesFor = async (actor: Actor, tree: OrgTree, orderId: string) => {
  const ctx = await flowCtx(actor, tree);
  const o = await loadOrder(ctx, orderId);
  if (!(await mayAssignTeam(ctx, o))) throw new AppError(403, TEAM_NOT_ALLOWED);
  const choices = await choicesFor(ctx, o);
  // ADR 0142: each team's Leader(s), and whether the team is ticked now (main or extra).
  const heads = await prisma.membership.findMany({
    where: { unitId: { in: choices.map((t) => t.id) }, position: 'HEAD', user: { deletedAt: null, accountStatus: 'ACTIVE' } },
    orderBy: { user: { fullName: 'asc' } },
    select: { unitId: true, user: { select: { fullName: true } } },
  });
  const leaderOf = (id: string) => heads.filter((h) => h.unitId === id).map((h) => h.user.fullName).join(', ') || null;
  const ticked = new Set([...(teamOf(o) ? [teamOf(o)!] : []), ...o.project.extraTeams.map((t) => t.teamId)]);
  return choices.map((t) => ({
    id: t.id,
    name: t.name,
    ...(t.line ? { line: t.line } : {}),
    ...('manager' in t && t.manager ? { manager: t.manager } : {}),
    leader: leaderOf(t.id),
    selected: ticked.has(t.id),
    removable: mayRemoveTeam(ctx, t.id),
  }));
};

const projectTypeId = z.string().uuid().nullish();
/** 2026-12-30: "Choose team" on an order that needs a team: refused with 409 when it got a team meanwhile. */
const expectNoTeam = z.literal(true).optional();
/** 2026-12-30: moving an order that has a main team to another main team needs the user's confirm ("Make main"). */
const confirmMainChange = z.boolean().optional();
/** ADR 0142: `{ teamIds, projectTypeId?, expectNoTeam?, confirmMainChange? }`, main team first. The older `{ teamId }` sets only the main team and keeps the extra teams. */
export const assignTeamSchema = z
  .union([
    z
      .object({
        teamIds: z
          .array(z.string().uuid())
          .min(1)
          .max(50)
          .refine((ids) => new Set(ids).size === ids.length, 'Each team only once'),
        projectTypeId,
        expectNoTeam,
        confirmMainChange,
      })
      .strict(),
    z.object({ teamId: z.string().uuid(), projectTypeId, expectNoTeam, confirmMainChange }).strict(),
  ])
  .transform((b) => ({
    teamIds: 'teamIds' in b ? b.teamIds : [b.teamId],
    projectTypeId: b.projectTypeId,
    mainOnly: !('teamIds' in b),
    expectNoTeam: !!b.expectNoTeam,
    confirmMainChange: !!b.confirmMainChange,
  }));

export const assignTeam = async (actor: Actor, tree: OrgTree, orderId: string, raw: unknown) => {
  const body = assignTeamSchema.parse(raw);
  const ctx = await flowCtx(actor, tree);
  // Checked before the scope: the team given meanwhile may be one the caller no longer sees.
  if (body.expectNoTeam && isWriter(ctx.actor) && (ctx.actor.systemRole === 'SUPER_ADMIN' || ctx.scope.opsManager)) {
    const given = await alreadyGiven(orderId);
    if (given) throw new AppError(409, given);
  }
  const o = await loadOrder(ctx, orderId);
  if (!(await mayAssignTeam(ctx, o))) throw new AppError(403, TEAM_NOT_ALLOWED);
  if (!isOpen(o)) throw new AppError(409, ORDER_CLOSED);
  const choices = await choicesFor(ctx, o);
  const chosen = new Set(choices.map((t) => t.id));
  const team = choices.find((t) => t.id === body.teamIds[0]);
  if (!team) throw new AppError(403, TEAM_NOT_YOURS);
  const current = new Set(o.project.extraTeams.map((t) => t.teamId));
  // An extra team outside the caller's choices may be sent back as it is, never added.
  if (body.teamIds.slice(1).some((id) => !chosen.has(id) && !current.has(id))) throw new AppError(403, TEAM_NOT_YOURS);
  if (body.projectTypeId) {
    const type = await prisma.projectType.findFirst({ where: { id: body.projectTypeId, isActive: true }, select: { id: true } });
    if (!type) throw new AppError(400, TYPE_NOT_FOUND);
  }

  // The order of teamIds picks the main team, so a change of an existing main team must be confirmed. The first team of
  // an order that has none (Needs a team) needs no confirm.
  const mainNow = teamOf(o);
  if (mainNow && mainNow !== team.id && !body.confirmMainChange) throw new AppError(409, CONFIRM_MAIN_CHANGE);

  const sameTeam = o.project.teamId === team.id && teamOf(o) === team.id;
  const typeChanges = !!body.projectTypeId && body.projectTypeId !== o.projectTypeId;
  // An older client that sends only `{ teamId }` never drops the extra teams it does not know about.
  const wanted = (body.mainOnly ? [...current] : body.teamIds.slice(1)).filter((id) => id !== team.id);
  // Extras the caller may change: added from their choices; removed only when among their choices and theirs (ADR 0157).
  const extrasChange = (have: Set<string>) => ({
    add: wanted.filter((id) => !have.has(id) && chosen.has(id)),
    remove: [...have].filter((id) => !wanted.includes(id) && mayRemoveTeam(ctx, id) && id !== team.id),
  });
  const planned = extrasChange(current);
  if ([...current].some((id) => !wanted.includes(id) && id !== team.id && !mayRemoveTeam(ctx, id))) throw new AppError(403, TEAM_NOT_REMOVABLE);
  if (sameTeam && !typeChanges && !planned.add.length && !planned.remove.length) {
    throw new AppError(400, body.teamIds.length > 1 || current.size ? 'Nothing to change' : 'The order is already with this team');
  }
  // ADR 0106: only this order moves, into the team's own thread with the client.
  const moved = sameTeam
    ? null
    : await changeTeam(actor, tree, o.projectId, team.id, o.id).catch(async (err: unknown) => {
        // Two Managers saving at once: the second one hears who won.
        const given = body.expectNoTeam && err instanceof AppError && err.statusCode === 409 ? await alreadyGiven(o.id) : null;
        throw given ? new AppError(409, given) : err;
      });
  const projectId = moved?.projectId ?? o.projectId;
  if (typeChanges) {
    await prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: o.id }, data: { projectTypeId: body.projectTypeId } });
      await writeAudit(tx, {
        entity: 'ORDER',
        entityId: o.id,
        action: 'UPDATE',
        actorId: actor.id,
        changes: { projectTypeId: { from: o.projectTypeId, to: body.projectTypeId } },
        meta: { projectId, reason: 'project type chosen with the team' },
      });
    });
  }
  // ADR 0142: the extra teams of the thread the order is in now.
  const have = await extraTeamsOf(prisma, projectId);
  const change = extrasChange(new Set(have.map((t) => t.id)));
  if (change.add.length || change.remove.length) {
    const nameOf = new Map<string, string>([...choices.map((t) => [t.id, t.name] as const), ...have.map((t) => [t.id, t.name] as const)]);
    const ref = (id: string): TeamRef => ({ id, name: nameOf.get(id) ?? '' });
    const done = await prisma.$transaction((tx) => changeExtraTeams(tx, tree, { projectId, add: change.add.map(ref), remove: change.remove.map(ref), actorId: actor.id, side: null, now: new Date() }), {
      timeout: 60_000,
      maxWait: 60_000,
    });
    await done.publish();
  }
  const teams = [{ id: team.id, name: team.name }, ...(await extraTeamsOf(prisma, projectId))];
  // `sees` false: the team is under another Manager, so the caller no longer opens the order.
  return { orderId: o.id, projectId, sees: !moved || !!moved.project, team: { id: team.id, name: team.name }, teams, projectTypeId: body.projectTypeId ?? o.projectTypeId };
};

const idOf = (raw: unknown): string => {
  const id = z.string().uuid().safeParse(raw);
  if (!id.success) throw new AppError(404, ORDER_NOT_FOUND);
  return id.data;
};

/** GET /flow/team-choices?orderId= */
export const teamChoicesHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Teams', data: await teamChoicesFor(actor, tree, idOf(req.query.orderId)) });
});

/**
 * ADR 0153: GET /flow/orders/:orderId/link. Where a shared link (/o/<orderId>) opens: the order's thread, for whoever
 * may open it today (the same check as the order page); 404 for anyone else.
 */
export const orderLinkHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const o = await loadOrder(await flowCtx(actor, tree), idOf(req.params.orderId));
  sendResponse(res, { statusCode: 200, success: true, message: 'Order', data: { projectId: o.projectId, orderId: o.id } });
});

/** POST /flow/orders/:orderId/team { teamIds, projectTypeId? } (or the older { teamId }) */
export const assignTeamHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const data = await assignTeam(actor, tree, idOf(req.params.orderId), req.body);
  sendResponse(res, { statusCode: 200, success: true, message: `Assigned to ${data.teams.map((t) => t.name).join(' + ')}.`, data });
});
