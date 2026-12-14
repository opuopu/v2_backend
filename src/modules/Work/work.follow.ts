import type { Request } from 'express';
import { z } from 'zod';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';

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

const uuid = z.string().uuid();

/** POST /work/projects/:id/leave */
export const leaveThreadHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const id = uuid.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, NOT_FOLLOWING);
  if (req.actor.systemRole === 'VIEWER') throw new AppError(403, 'You have view-only access.');
  const data = await leaveThread(req.actor, id.data);
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});
