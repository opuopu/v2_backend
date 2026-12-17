import type { Request } from 'express';
import { z } from 'zod';
import { canManageAllProfiles, departmentKindOf, headsAbove, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';

// T-292 / ADR 0060 Q3: a profile's default Ops team routes its new orders to one Ops Lead when Delivered By names
// no team. Set by Super Admin, or a Manager (Head or Manager of a department or service line) above the profile's
// Sales team or above the Ops team being set or replaced.

export const PROFILE_NOT_FOUND = 'Profile not found';
export const NOT_ALLOWED = 'Only Super Admin or a Manager can set the default Ops team.';
export const NOT_OPS_TEAM = 'Pick an Operation team.';

export const defaultOpsTeamBodySchema = z.object({ teamId: z.string().uuid().nullable() }).strict();

const isOpsTeam = (tree: OrgTree, id: string) => {
  const u = tree.get(id);
  return !!u && u.isActive && u.type === 'TEAM' && departmentKindOf(tree, id) === 'OPERATION';
};

export const setDefaultOpsTeam = async (actor: Actor, tree: OrgTree, profileId: string, teamId: string | null) => {
  const p = await prisma.profile.findUnique({ where: { id: profileId }, select: { id: true, name: true, salesTeamId: true, defaultOpsTeamId: true } });
  if (!p) throw new AppError(404, PROFILE_NOT_FOUND);
  if (!isWriter(actor)) throw new AppError(403, NOT_ALLOWED);
  const allowed =
    canManageAllProfiles(actor, tree) ||
    (!!p.salesTeamId && headsAbove(actor, tree, p.salesTeamId)) ||
    (!!teamId && headsAbove(actor, tree, teamId)) ||
    (!!p.defaultOpsTeamId && headsAbove(actor, tree, p.defaultOpsTeamId));
  if (!allowed) throw new AppError(403, NOT_ALLOWED);
  if (teamId && !isOpsTeam(tree, teamId)) throw new AppError(422, NOT_OPS_TEAM);
  if (p.defaultOpsTeamId === teamId) return { profileId: p.id, defaultOpsTeamId: teamId };
  await prisma.$transaction(async (tx) => {
    await tx.profile.update({ where: { id: p.id }, data: { defaultOpsTeamId: teamId } });
    await writeAudit(tx, { entity: 'PROFILE', entityId: p.id, action: 'UPDATE', actorId: actor.id, changes: { defaultOpsTeamId: [p.defaultOpsTeamId, teamId] }, meta: { name: p.name } });
  });
  return { profileId: p.id, defaultOpsTeamId: teamId };
};

/** PATCH /profiles/:id/default-ops-team */
export const defaultOpsTeamHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new AppError(404, PROFILE_NOT_FOUND);
  const body = defaultOpsTeamBodySchema.parse(req.body);
  const data = await setDefaultOpsTeam(req.actor, req.orgTree, id.data, body.teamId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Default Ops team saved', data });
});
