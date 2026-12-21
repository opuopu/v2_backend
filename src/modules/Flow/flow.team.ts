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
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { logEvent } from '../Work/work.actions';
import { noticeProjectSelect, workNotice } from '../Work/work.notify';
import { changeTeam, teamChoices } from '../Work/work.team';
import { teamOf } from './flow.rows';
import { callerOf, flowCtx, type FlowCtx } from './flow.scope';
import { isOpen } from './flow.step';

// ADR 0102: "Assign a team" (GET /flow/team-choices?orderId=, POST /flow/orders/:orderId/team).
//
// Who: the Super Admin, or the Operations Manager above the order's team. While the order has no team: an Operations
// Manager whose service line is the order's, or any Operations Manager when the line cannot be known (flow.scope.ts).
// A Manager picks only among the teams under their own service lines. Team Leaders, members, Sales and Viewers never.
//
// The change itself is the existing change-team action (work.team.ts): the same notices, followers, audit lines and
// the same standing against the next KAM sync. The project type is saved on the order after it.

export const ORDER_NOT_FOUND = 'Order not found';
export const TEAM_NOT_ALLOWED = 'Only the Operations Manager of this service line can assign a team.';
export const TEAM_NOT_YOURS = 'Pick one of your own teams.';
export const ORDER_CLOSED = 'This order is closed.';
export const TYPE_NOT_FOUND = 'Project type not found';

const orderSelect = {
  id: true,
  projectId: true,
  kamStatus: true,
  opsStage: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  projectTypeId: true,
  project: { select: { teamId: true, serviceLineId: true, category: true, currentOrderId: true } },
} as const;

/** The order, when the caller may open its project; 404 otherwise, as for an id that does not exist. */
const loadOrder = async (ctx: FlowCtx, orderId: string) => {
  const o = await prisma.order.findFirst({ where: { AND: [{ id: orderId }, ctx.scopeWhere] }, select: orderSelect });
  if (!o) throw new AppError(404, ORDER_NOT_FOUND);
  return o;
};

/** Whether the caller may give this order a team. Checked on the server for the choices, the action and the page flag. */
export const mayAssignTeam = async (ctx: FlowCtx, o: { deliveredByTeamId: string | null; deliveredBy: string | null; project: { teamId: string | null; serviceLineId: string | null; category: string | null } }): Promise<boolean> => {
  const teamId = teamOf(o);
  // ADR 0104: a BDT order never goes to an Operation team.
  if (!isWriter(ctx.actor) || isBdtProject(ctx.scope, { teamId })) return false;
  if (ctx.actor.systemRole === 'SUPER_ADMIN') return true;
  if (teamId) return ctx.scope.opsManagedTeams.has(teamId);
  if (!ctx.scope.opsManager) return false;
  const line = (await ctx.matcher()).lineOf(o.project);
  return !line || ctx.lines.includes(line);
};

/** The teams the caller may pick: every active Operation team for the Super Admin, a Manager's own teams otherwise. */
const choicesFor = async (ctx: FlowCtx) => {
  const all = await teamChoices(ctx.tree);
  return ctx.actor.systemRole === 'SUPER_ADMIN' ? all : all.filter((t) => ctx.scope.opsManagedTeams.has(t.id));
};

export const teamChoicesFor = async (actor: Actor, tree: OrgTree, orderId: string) => {
  const ctx = await flowCtx(actor, tree);
  const o = await loadOrder(ctx, orderId);
  if (!(await mayAssignTeam(ctx, o))) throw new AppError(403, TEAM_NOT_ALLOWED);
  return (await choicesFor(ctx)).map((t) => ({ id: t.id, name: t.name }));
};

export const assignTeamSchema = z.object({ teamId: z.string().uuid(), projectTypeId: z.string().uuid().nullish() }).strict();

const giveOrderTeam = async (actor: Actor, tree: OrgTree, o: Awaited<ReturnType<typeof loadOrder>>, team: { id: string; name: string }) => {
  const now = new Date();
  const publish = await prisma.$transaction(async (tx) => {
    // Guarded, so two people choosing at once cannot both win.
    const { count } = await tx.order.updateMany({ where: { id: o.id, deliveredByTeamId: null }, data: { deliveredByTeamId: team.id } });
    if (count !== 1) throw new AppError(409, 'Someone else just gave this order a team. Refresh the page.');
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { deliveredByTeamId: { from: null, to: team.id } },
      meta: { projectId: o.projectId, reason: 'team chosen for the order in the portal' },
    });
    await logEvent(tx, { projectId: o.projectId, orderId: o.id, type: 'TEAM_CHANGED', actorId: actor.id, side: 'OPERATION', meta: { toTeamId: team.id, toTeamName: team.name, fromTeamId: null, fromTeamName: null } }, now);
    // The team opens the project through its current order, so only then is there something to tell it.
    if (o.project.currentOrderId !== o.id) return null;
    const p = await tx.project.findUniqueOrThrow({ where: { id: o.projectId }, select: noticeProjectSelect });
    const notice = await workNotice(tx, tree, { ...p, teamId: team.id, team: { name: team.name } }, {
      type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
      to: ['OPERATION'],
      fromSide: null,
      actorId: actor.id,
      popup: true,
      extra: { toTeamId: team.id, message: `New project assigned: ${p.name}` },
    }, now);
    return notice.publish;
  });
  await publish?.();
};

export const assignTeam = async (actor: Actor, tree: OrgTree, orderId: string, raw: unknown) => {
  const body = assignTeamSchema.parse(raw);
  const ctx = await flowCtx(actor, tree);
  const o = await loadOrder(ctx, orderId);
  if (!(await mayAssignTeam(ctx, o))) throw new AppError(403, TEAM_NOT_ALLOWED);
  if (!isOpen(o)) throw new AppError(409, ORDER_CLOSED);
  const team = (await choicesFor(ctx)).find((t) => t.id === body.teamId);
  if (!team) throw new AppError(403, TEAM_NOT_YOURS);
  if (body.projectTypeId) {
    const type = await prisma.projectType.findFirst({ where: { id: body.projectTypeId, isActive: true }, select: { id: true } });
    if (!type) throw new AppError(400, TYPE_NOT_FOUND);
  }

  const sameTeam = o.project.teamId === team.id && teamOf(o) === team.id;
  const typeChanges = !!body.projectTypeId && body.projectTypeId !== o.projectTypeId;
  if (sameTeam && !typeChanges) throw new AppError(400, 'The order is already with this team');
  // The project has a team and only this order waits for one (its Delivered By names an unknown team): the client's
  // other orders stay where they are.
  if (!teamOf(o) && o.project.teamId) await giveOrderTeam(actor, tree, o, team);
  else if (!sameTeam) await changeTeam(actor, tree, o.projectId, team.id);
  if (typeChanges) {
    await prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: o.id }, data: { projectTypeId: body.projectTypeId } });
      await writeAudit(tx, {
        entity: 'ORDER',
        entityId: o.id,
        action: 'UPDATE',
        actorId: actor.id,
        changes: { projectTypeId: { from: o.projectTypeId, to: body.projectTypeId } },
        meta: { projectId: o.projectId, reason: 'project type chosen with the team' },
      });
    });
  }
  return { orderId: o.id, projectId: o.projectId, team: { id: team.id, name: team.name }, projectTypeId: body.projectTypeId ?? o.projectTypeId };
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

/** POST /flow/orders/:orderId/team { teamId, projectTypeId? } */
export const assignTeamHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const data = await assignTeam(actor, tree, idOf(req.params.orderId), req.body);
  sendResponse(res, { statusCode: 200, success: true, message: `Assigned to ${data.team.name}.`, data });
});
