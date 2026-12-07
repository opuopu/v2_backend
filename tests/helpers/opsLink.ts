import type { PrismaClient } from '../../generated/prisma/client';

type ProjectWhere = NonNullable<NonNullable<Parameters<PrismaClient['project']['findMany']>[0]>['where']>;

// T-294: a plain Operation member sees a project only as an order's assignee or a project helper, and Operation
// notices go to the assignee and helpers only once the project has an assignee. Old tests that act as unassigned
// members call this at the end of their setup. Everyone in `userIds` becomes a helper on each project that matches
// `where`. With `assignFirst`, the first person also becomes the assignee of the current order (one is created when
// the project has none). The helper rows and orders go when the projects are deleted.
export const linkOpsMembers = async (prisma: PrismaClient, where: ProjectWhere, userIds: string[], assignFirst = false) => {
  const projects = await prisma.project.findMany({ where, select: { id: true, currentOrderId: true } });
  await prisma.projectHelper.createMany({
    data: projects.flatMap((p) => userIds.map((userId) => ({ projectId: p.id, userId, addedById: userIds[0] }))),
    skipDuplicates: true,
  });
  if (!assignFirst) return;
  for (const p of projects) {
    if (p.currentOrderId) {
      await prisma.order.updateMany({ where: { id: p.currentOrderId, assigneeId: null }, data: { assigneeId: userIds[0], assignedAt: new Date() } });
      continue;
    }
    const key = `LK-${p.id}`;
    const order = await prisma.order.create({ data: { projectId: p.id, orderKey: key, orderNumber: key, kamStatus: 'WIP', assigneeId: userIds[0], assignedAt: new Date() }, select: { id: true } });
    await prisma.project.update({ where: { id: p.id }, data: { currentOrderId: order.id } });
  }
};
