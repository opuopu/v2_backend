import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { canMarkMaintenance, workScope } from './work.access';
import { loadProject, sidesOf } from './work.service';

// ADR 0090: Sales (or Super Admin) moves a delivered project to Maintenance. The KAM sync then keeps it there
// while the sheet still says Delivered (kam.plan.ts, kam.status.ts).

export const NOT_DELIVERED = 'Only a delivered project can be marked as maintenance.';
export const MARKED = 'Project moved to Maintenance.';

export const markMaintenance = async (actor: Actor, tree: OrgTree, projectId: string): Promise<{ id: string; status: 'MAINTENANCE' }> => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  if (!canMarkMaintenance(actor, scope, sidesOf(p))) throw new AppError(403, 'You are not allowed to mark this project as maintenance');
  if (p.status !== 'DELIVERED') throw new AppError(409, NOT_DELIVERED);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    // Only from Delivered, so a sync that moved the status meanwhile is not overwritten.
    const { count } = await tx.project.updateMany({ where: { id: projectId, status: 'DELIVERED' }, data: { status: 'MAINTENANCE', workActivityAt: now } });
    if (count === 0) throw new AppError(409, NOT_DELIVERED);
    await tx.workEvent.create({
      data: { projectId, type: 'KAM_STATUS', actorId: actor.id, meta: { from: 'DELIVERED', to: 'MAINTENANCE', manual: true }, createdAt: now },
    });
  });
  return { id: projectId, status: 'MAINTENANCE' };
};
