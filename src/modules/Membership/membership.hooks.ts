import type { Prisma } from '../../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';
import { teamOrderWhere } from '../Work/work.orderTeam';

export type MemberMoved = { userId: string; fromUnitId: string; toUnitId: string; actorId: string };

/**
 * Called inside the move transaction. ADR 0097 §9: leaving the old team works like being removed from it: the open
 * orders of that team go back to its New / Unassigned list, and the threads kept from that team end. Throwing rolls
 * the move back.
 */
export const onMemberMoved = async (tx: Prisma.TransactionClient, moved: MemberMoved): Promise<void> =>
  onMemberRemoved(tx, { userId: moved.userId, unitId: moved.fromUnitId, actorId: moved.actorId });

export type MemberRemoved = { userId: string; unitId: string; actorId: string };

/**
 * ADR 0077: called inside the remove transaction. The person's open orders of that team go back to the team's
 * New / Unassigned list, so the Lead assigns them again. Delivered and done orders keep their assignee.
 */
export const onMemberRemoved = async (tx: Prisma.TransactionClient, removed: MemberRemoved): Promise<void> => {
  // ADR 0097 §10: threads the person kept because of this team (after a team change, ADR 0096) end with the team.
  await tx.projectFollower.deleteMany({ where: { userId: removed.userId, fromTeamId: removed.unitId } });
  await unassignOpenOrders(tx, removed.userId, teamOrderWhere([removed.unitId]), removed.actorId, 'assignee removed from the team');
};

/**
 * ADR 0077: the person's open orders (not Delivered or Done) matching `where` lose their assignee, so the Lead
 * assigns them again. Delivered and done orders keep their assignee.
 */
export const unassignOpenOrders = async (
  tx: Prisma.TransactionClient,
  userId: string,
  where: Prisma.OrderWhereInput,
  actorId: string,
  reason: string,
): Promise<void> => {
  const open = await tx.order.findMany({
    where: { AND: [{ assigneeId: userId, opsStage: { notIn: ['DELIVERED', 'DONE'] } }, where] },
    select: { id: true, projectId: true },
  });
  if (open.length === 0) return;
  await tx.order.updateMany({ where: { id: { in: open.map((o) => o.id) } }, data: { assigneeId: null, assignedAt: null } });
  for (const o of open) {
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'UPDATE',
      actorId,
      changes: { assigneeId: { from: userId, to: null } },
      meta: { projectId: o.projectId, reason },
    });
  }
};
