import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';

// ADR 0155: an order can have several members. Each row of order_assignees is one member, and each member gets exactly
// what a single assignee got before. Order.assigneeId stays as a mirror of the earliest member (null when none), so
// code that only shows one name keeps working; every "is this person on the order" check reads the rows here.

type Db = Prisma.TransactionClient | typeof prisma;

export type AssigneeRef = { id: string; name: string };

/** Orders this user is a member of. */
export const assignedToWhere = (userId: string): Prisma.OrderWhereInput => ({ assignees: { some: { userId } } });

/** Orders with at least one member / with none. */
export const hasAssigneeWhere: Prisma.OrderWhereInput = { assignees: { some: {} } };
export const noAssigneeWhere: Prisma.OrderWhereInput = { assignees: { none: {} } };

/** The select that gives an order's members, earliest first. */
export const assigneesSelect = {
  orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
  select: { userId: true, user: { select: { fullName: true } } },
} as const satisfies Prisma.Order$assigneesArgs;

export const toRefs = (rows: { userId: string; user: { fullName: string } }[]): AssigneeRef[] => rows.map((r) => ({ id: r.userId, name: r.user.fullName }));

/** The member ids of one order, earliest first. */
export const assigneeIdsOf = async (db: Db, orderId: string): Promise<string[]> =>
  (await db.orderAssignee.findMany({ where: { orderId }, orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { userId: true } })).map((r) => r.userId);

/** Members per order for many orders, earliest first. */
export const assigneesByOrder = async (db: Db, orderIds: string[]): Promise<Map<string, AssigneeRef[]>> => {
  const out = new Map<string, AssigneeRef[]>();
  if (!orderIds.length) return out;
  const rows = await db.orderAssignee.findMany({
    where: { orderId: { in: orderIds } },
    orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    select: { orderId: true, userId: true, user: { select: { fullName: true } } },
  });
  for (const r of rows) {
    const list = out.get(r.orderId) ?? [];
    list.push({ id: r.userId, name: r.user.fullName });
    out.set(r.orderId, list);
  }
  return out;
};

/** True when the user is one of the order's members. */
export const isAssignee = async (db: Db, orderId: string, userId: string): Promise<boolean> =>
  !!(await db.orderAssignee.findUnique({ where: { orderId_userId: { orderId, userId } }, select: { id: true } }));

/** Points Order.assigneeId / assignedAt at the earliest member, or clears them when none is left. */
export const syncPrimaryAssignee = async (tx: Prisma.TransactionClient, orderId: string): Promise<void> => {
  const first = await tx.orderAssignee.findFirst({ where: { orderId }, orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { userId: true, assignedAt: true } });
  await tx.order.update({ where: { id: orderId }, data: first ? { assigneeId: first.userId, assignedAt: first.assignedAt } : { assigneeId: null, assignedAt: null } });
};

/** Removes every member of these orders (a team change, a merge). */
export const clearAssignees = async (tx: Prisma.TransactionClient, orderIds: string[]): Promise<void> => {
  if (!orderIds.length) return;
  await tx.orderAssignee.deleteMany({ where: { orderId: { in: orderIds } } });
  await tx.order.updateMany({ where: { id: { in: orderIds } }, data: { assigneeId: null, assignedAt: null } });
};

/** Removes one member from these orders and keeps the others (a member leaving the team). */
export const removeAssigneeFrom = async (tx: Prisma.TransactionClient, orderIds: string[], userId: string): Promise<void> => {
  if (!orderIds.length) return;
  await tx.orderAssignee.deleteMany({ where: { orderId: { in: orderIds }, userId } });
  for (const id of orderIds) await syncPrimaryAssignee(tx, id);
};

/** Open board orders per member, as the assign list and the desk count them. */
export const activeCountByUser = async (db: Db, userIds: string[], orderWhere: Prisma.OrderWhereInput): Promise<Map<string, number>> => {
  if (!userIds.length) return new Map();
  const rows = await db.orderAssignee.groupBy({ by: ['userId'], where: { userId: { in: userIds }, order: orderWhere }, _count: { _all: true } });
  return new Map(rows.map((r) => [r.userId, r._count._all]));
};
