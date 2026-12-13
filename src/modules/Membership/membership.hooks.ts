import type { Prisma } from '../../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';

export type MemberMoved = { userId: string; fromUnitId: string; toUnitId: string };

/**
 * Called inside the move transaction. A later task re-checks the member's open project
 * assignments here (ORG-11); until then it does nothing. Throwing rolls the move back.
 */
export const onMemberMoved = async (_tx: Prisma.TransactionClient, _moved: MemberMoved): Promise<void> => {};

export type MemberRemoved = { userId: string; unitId: string; actorId: string };

/**
 * ADR 0077: called inside the remove transaction. The person's open orders of that team go back to the team's
 * New / Unassigned list, so the Lead assigns them again. Delivered and done orders keep their assignee.
 */
export const onMemberRemoved = async (tx: Prisma.TransactionClient, removed: MemberRemoved): Promise<void> => {
  const open = await tx.order.findMany({
    where: { assigneeId: removed.userId, deliveredByTeamId: removed.unitId, opsStage: { notIn: ['DELIVERED', 'DONE'] } },
    select: { id: true, projectId: true },
  });
  if (open.length === 0) return;
  await tx.order.updateMany({ where: { id: { in: open.map((o) => o.id) } }, data: { assigneeId: null, assignedAt: null } });
  for (const o of open) {
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'UPDATE',
      actorId: removed.actorId,
      changes: { assigneeId: { from: removed.userId, to: null } },
      meta: { projectId: o.projectId, reason: 'assignee removed from the team' },
    });
  }
};
