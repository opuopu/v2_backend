import type { Request } from 'express';
import { z } from 'zod';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { projectTeamIds, workScope } from './work.access';
import { loadProject, sidesOf } from './work.service';

// ADR 0096: after a project moves to another Operation team, the old team's people on it keep the thread
// (ProjectFollower) until they press Leave thread. Leaving removes only their own access and leaves a line in the
// thread ("Rakib left the thread"). Nothing else about the project changes.

export const NOT_FOLLOWING = 'You are not keeping this thread.';

export const leaveThread = async (actor: Actor, projectId: string, now: Date = new Date()) => {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.projectFollower.deleteMany({ where: { projectId, userId: actor.id } });
    if (count !== 1) throw new AppError(404, NOT_FOLLOWING);
    const who = (await tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
    await tx.workEvent.create({
      data: { projectId, type: 'THREAD_LEFT', actorId: actor.id, meta: { side: 'OPERATION', name: who, line: `${who} left the thread` }, createdAt: now },
    });
    await writeAudit(tx, { entity: 'PROJECT', entityId: projectId, action: 'UPDATE', actorId: actor.id, meta: { reason: 'left the thread after a team change' } });
  });
  return { projectId, message: 'You left the thread.' };
};

/**
 * ADR 0097 §12: the project's own team decides. Its Lead (or a Manager above it) and the Super Admin may remove
 * someone who kept the thread; the list of those people is shown to them. ADR 0142: the Lead of an extra team of
 * the project decides as the main team's Lead does. Takes the main team alone or every team of the project.
 */
export const canRemoveFollowers = (actor: Actor, tree: OrgTree, teams: string | null | readonly string[]): boolean => {
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (actor.systemRole === 'VIEWER') return false;
  const ids = typeof teams === 'string' ? [teams] : (teams ?? []);
  if (!ids.length) return false;
  const leads = workScope(actor, tree).leads;
  return ids.some((t) => leads.has(t));
};

export const followersOf = async (projectId: string) =>
  (await prisma.projectFollower.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' }, select: { userId: true, user: { select: { fullName: true } } } })).map((f) => ({
    userId: f.userId,
    name: f.user.fullName,
  }));

export const NOT_ALLOWED_REMOVE = 'Only the Lead of this project\'s team can remove people from the thread.';

export const removeFollower = async (actor: Actor, tree: OrgTree, projectId: string, userId: string, now: Date = new Date()) => {
  const p = await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  if (!canRemoveFollowers(actor, tree, projectTeamIds(sidesOf(p)))) throw new AppError(403, NOT_ALLOWED_REMOVE);
  const name = await prisma.$transaction(async (tx) => {
    const { count } = await tx.projectFollower.deleteMany({ where: { projectId, userId } });
    if (count !== 1) throw new AppError(404, 'This person does not keep this thread.');
    const [who, by] = await Promise.all([
      tx.user.findUnique({ where: { id: userId }, select: { fullName: true } }),
      tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }),
    ]);
    const n = who?.fullName ?? 'Someone';
    await tx.workEvent.create({
      data: {
        projectId,
        type: 'THREAD_LEFT',
        actorId: actor.id,
        meta: { side: 'OPERATION', userId, name: n, byName: by?.fullName ?? null, line: `${n} was removed from the thread by ${by?.fullName ?? 'the Lead'}` },
        createdAt: now,
      },
    });
    await writeAudit(tx, { entity: 'PROJECT', entityId: projectId, action: 'UPDATE', actorId: actor.id, changes: { follower: { from: userId, to: null } }, meta: { reason: 'removed from the thread' } });
    return n;
  });
  return { projectId, userId, message: `${name} was removed from the thread.` };
};

const uuid = z.string().uuid();

/** DELETE /work/projects/:id/followers/:userId */
export const removeFollowerHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const id = uuid.safeParse(req.params.id);
  const userId = uuid.safeParse(req.params.userId);
  if (!id.success || !userId.success) throw new AppError(404, 'This person does not keep this thread.');
  const data = await removeFollower(req.actor, req.orgTree, id.data, userId.data);
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});

/** POST /work/projects/:id/leave */
export const leaveThreadHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, NOT_FOLLOWING);
  if (req.actor.systemRole === 'VIEWER') throw new AppError(403, 'You have view-only access.');
  const data = await leaveThread(req.actor, id.data);
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});
