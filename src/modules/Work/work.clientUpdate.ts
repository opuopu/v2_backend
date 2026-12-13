import type { Request } from 'express';
import type { Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { requireFeature } from '../../config/features';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { closeTicketsByCause } from '../Ticket/ticket.service';
import { workScope } from './work.access';
import { announceWorkChange, noticeProjectSelect } from './work.notify';
import { loadProject } from './work.service';

// T-310 / ADR 0063, spec Part 8 item 1: who may ask for the AI client update draft and press "Mark client updated".
// Sales only: the member holding the project's profile now, or a Lead or Manager of that profile's Sales team (or
// a unit above it). Viewers, Super Admin outside the team and every Operation person are refused. Holds are read
// from the database on every call. Mark client updated writes a CLIENT_UPDATED log line on the current order, an
// audit row, and closes the open Client update due ticket; the minute job then counts its 2 days from this line.

type Db = typeof prisma | Prisma.TransactionClient;

export const CLIENT_UPDATE_NOT_ALLOWED = 'Only Sales on this profile can do this.';
export const CLIENT_UPDATED_LINE = (name: string) => `Client updated by ${name}`;

export type ClientUpdateProject = { id: string; profileId: string | null; currentOrderId: string | null; salesTeamId: string };

/** The project when the actor may write its client update, else null. */
export const clientUpdateAccess = async (db: Db, actor: Actor, tree: OrgTree, projectId: string): Promise<ClientUpdateProject | null> => {
  if (!isWriter(actor)) return null;
  const p = await db.project.findUnique({ where: { id: projectId }, select: { id: true, profileId: true, currentOrderId: true, profile: { select: { salesTeamId: true } } } });
  const salesTeamId = p?.profile?.salesTeamId;
  if (!p || !p.profileId || !salesTeamId) return null;
  const scope = workScope(actor, tree);
  if (!scope.salesTeams.has(salesTeamId)) return null;
  const out = { id: p.id, profileId: p.profileId, currentOrderId: p.currentOrderId, salesTeamId };
  // A Lead or Manager over the team: any project of its profiles.
  if (!scope.salesMemberTeams.has(salesTeamId)) return out;
  // A plain member: only while holding the profile.
  const hold = await db.profileHold.findFirst({ where: { profileId: p.profileId, userId: actor.id, endedAt: null }, select: { id: true } });
  return hold ? out : null;
};

/** POST /work/projects/:id/client-updated */
export const markClientUpdated = async (actor: Actor, tree: OrgTree, projectId: string, now: Date = new Date()) => {
  // T-337: off with FEATURE_CLIENT_UPDATES.
  requireFeature('clientUpdates');
  // Not visible: 404 (loadProject); visible but not Sales of this profile: 403.
  await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  if (!(await clientUpdateAccess(prisma, actor, tree, projectId))) throw new AppError(403, CLIENT_UPDATE_NOT_ALLOWED);
  const later: (() => Promise<void>)[] = [];
  const out = await prisma.$transaction(async (tx) => {
    const again = await clientUpdateAccess(tx, actor, tree, projectId);
    if (!again) throw new AppError(403, CLIENT_UPDATE_NOT_ALLOWED);
    const byName = (await tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
    const line = CLIENT_UPDATED_LINE(byName);
    const event = await tx.workEvent.create({
      data: { projectId, orderId: again.currentOrderId, type: 'CLIENT_UPDATED', actorId: actor.id, meta: { side: 'SALES', orderId: again.currentOrderId, byName, line } as Prisma.InputJsonValue, createdAt: now },
      select: { id: true },
    });
    await tx.project.update({ where: { id: projectId }, data: { workActivityAt: now } });
    const open = await tx.ticket.findMany({ where: { projectId, type: 'CLIENT_UPDATE_DUE', status: 'OPEN' }, select: { id: true } });
    later.push(...(await closeTicketsByCause(tx, open.map((t) => t.id), actor.id, 'SALES', now)));
    await writeAudit(tx, {
      entity: 'PROJECT',
      entityId: projectId,
      action: 'CLIENT_UPDATED',
      actorId: actor.id,
      meta: { orderId: again.currentOrderId, eventId: String(event.id), closedTicketIds: open.map((t) => t.id) },
    });
    return { eventId: String(event.id), closedTickets: open.length, line };
  });
  for (const send of later) {
    try {
      await send();
    } catch (err) {
      console.error('Sending the ticket closed notice failed', projectId, (err as Error).message);
    }
  }
  const notice = await prisma.project.findUnique({ where: { id: projectId }, select: noticeProjectSelect });
  if (notice) await announceWorkChange(tree, notice, actor.id);
  return { projectId, at: now, ...out };
};

export const markClientUpdatedHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(404, 'Project not found');
  const data = await markClientUpdated(req.actor, req.orgTree, id);
  sendResponse(res, { statusCode: 200, success: true, message: 'Marked as client updated.', data });
});
