import { prisma } from '../../lib/prisma';

// ADR 0147: the Super Admin's safety list. Lists and counts show only orders of the tab marked Current, so an order
// still open (not Delivered, not Cancelled) that was last synced from an older tab would drop out of sight. These are
// listed on the Super Admin dashboard so KAM can add them to the current tab. Nothing is changed or hidden here.

export type NotInTabRow = { orderId: string; projectId: string; client: string; orderNumber: string | null; team: string | null; lastMonth: string | null };
export type NotInTab = { total: number; rows: NotInTabRow[] };

const NOT_IN_TAB_SHOWN = 50;

const where = { kamStatus: { notIn: ['DELIVERED' as const, 'CANCELLED' as const] }, sourceId: { not: null }, source: { isCurrent: false } };

export const openNotInTab = async (): Promise<NotInTab> => {
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      orderBy: [{ source: { month: 'desc' } }, { deadlineAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      take: NOT_IN_TAB_SHOWN,
      select: {
        id: true,
        projectId: true,
        orderNumber: true,
        deliveredByTeam: { select: { name: true } },
        source: { select: { month: true } },
        project: { select: { clientUserId: true, team: { select: { name: true } } } },
      },
    }),
  ]);
  return {
    total,
    rows: orders.map((o) => ({
      orderId: o.id,
      projectId: o.projectId,
      client: o.project.clientUserId,
      orderNumber: o.orderNumber,
      team: o.deliveredByTeam?.name ?? o.project.team?.name ?? null,
      // The month of the tab it was last synced from, as YYYY-MM.
      lastMonth: o.source ? o.source.month.toISOString().slice(0, 7) : null,
    })),
  };
};
