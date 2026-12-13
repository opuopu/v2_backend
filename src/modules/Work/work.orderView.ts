import type { Request } from 'express';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { sideOn, workScope } from './work.access';
import { waitingOrders } from './work.orderSync';
import { loadProject, NOT_FOUND, sidesOf } from './work.service';
import { idSchema } from './work.validation';
import { itemGate, seesHeld } from './work.qcgate';

// ADR 0060 §2.6 (T-272): the read side of a project's orders, for the chips above the thread and the Orders
// list in the Project panel. Access is the project's own: a project the caller may not open is "not found".

const cents = (v: bigint | null): number | null => (v === null ? null : Number(v));

const toOf = (meta: unknown): string | null => {
  const v = meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>).to : null;
  return typeof v === 'string' ? v : null;
};

/** GET /work/projects/:id/orders: the project's orders, oldest first, and the project total. */
export const projectOrders = async (actor: Actor, tree: OrgTree, id: string) => {
  const scope = workScope(actor, tree);
  // Same check as opening the project (throws 404 outside the caller's scope).
  const p = await loadProject(scope, id, { noTeam: true });
  // v4 UI wording §1.7: the waiting-order banner is for the Sales side only. A mirror problem only hides it.
  const waiting = sideOn(scope, sidesOf(p)) === 'SALES' ? waitingOrders(id).catch(() => []) : Promise.resolve([]);
  const [current, rows, counts, statusEvents] = await Promise.all([
    prisma.project.findUnique({ where: { id }, select: { currentOrderId: true } }),
    prisma.order.findMany({
      where: { projectId: id },
      select: {
        id: true,
        orderNumber: true,
        kamStatus: true,
        startDate: true,
        deadlineAt: true,
        valueCents: true,
        instructionUrl: true,
        deliveredBy: true,
        deliveredByTeam: { select: { name: true } },
        createdAt: true,
      },
    }),
    prisma.workItem.groupBy({ by: ['orderId'], where: { projectId: id, cancelledAt: null, orderId: { not: null }, ...itemGate(seesHeld(actor, scope, sidesOf(p))) }, _count: { _all: true } }),
    prisma.workEvent.findMany({
      where: { projectId: id, type: 'KAM_STATUS', orderId: { not: null } },
      orderBy: { id: 'asc' },
      select: { orderId: true, meta: true, createdAt: true },
    }),
  ]);
  const countOf = new Map(counts.map((c) => [c.orderId, c._count._all]));
  // When the order became Delivered in KAM, if the portal saw that change (the latest such event wins).
  const deliveredAt = new Map<string, Date>();
  for (const e of statusEvents) if (e.orderId && toOf(e.meta) === 'DELIVERED') deliveredAt.set(e.orderId, e.createdAt);
  const time = (d: Date | null) => (d ? d.getTime() : Number.NEGATIVE_INFINITY);
  const orders = [...rows]
    .sort((a, b) => time(a.startDate) - time(b.startDate) || a.createdAt.getTime() - b.createdAt.getTime())
    .map((o) => ({
      id: o.id,
      kamOrderId: o.orderNumber,
      status: o.kamStatus,
      startDate: o.startDate,
      deadlineAt: o.deadlineAt,
      valueCents: cents(o.valueCents),
      instructionUrl: o.instructionUrl,
      deliveredBy: o.deliveredByTeam?.name ?? o.deliveredBy,
      deliveredAt: o.kamStatus === 'DELIVERED' ? (deliveredAt.get(o.id) ?? null) : null,
      messageCount: countOf.get(o.id) ?? 0,
      isCurrent: o.id === current?.currentOrderId,
    }));
  return { orders, totalValueCents: cents(p.totalValueCents), waiting: await waiting };
};

/** Route handler (kept here so the order read side stays in one file). */
export const projectOrdersHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, NOT_FOUND);
  sendResponse(res, { statusCode: 200, success: true, message: 'Orders retrieved', data: await projectOrders(req.actor, req.orgTree, parsed.data) });
});
