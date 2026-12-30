import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import { isBdtMember } from '../../authz/rules';
import { prisma } from '../../lib/prisma';
import { dayParam } from '../../utils/dayRange';
import catchAsync from '../../utils/catchAsync';
import { buildRows, DUE_FIRST, rowSelect } from './flow.rows';
import { callerOf, flowCtx, lineOfTeam, teamOrderWhere, type FlowCtx } from './flow.scope';
import { checkOrderFilters, teamFilterWhere } from './flow.orderFilters';
import { NO_TEAM_WHERE, ORDERS_TABS, STATUS_KEYS, statusWhere, tabWhere, type OrdersTab, type StatusKey } from './flow.step';
import { searchTerm } from '../../utils/searchTerm';
import { extraTeamWhere } from '../Work/work.access';

// ADR 0102: the Orders page (GET /flow/orders). Every role reads the same list, cut to their own scope (flow.scope.ts).
// `meta.tabs` counts each tab with the same filters and search as the rows, so a tab's number is its list.

export const PAGE_SIZE = 30;
const uuid = z.string().uuid();
const querySchema = z.object({
  tab: z.enum(ORDERS_TABS as [OrdersTab, ...OrdersTab[]]).default('open'),
  status: z.enum(STATUS_KEYS as [StatusKey, ...StatusKey[]]).optional(),
  serviceLineId: uuid.optional(),
  teamId: uuid.optional(),
  assigneeId: uuid.optional(),
  profileId: uuid.optional(),
  /** The order date, both days included. */
  from: dayParam,
  to: dayParam,
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE).default(PAGE_SIZE),
});
export type OrdersQuery = z.infer<typeof querySchema>;

type W = Prisma.OrderWhereInput;
const contains = (q: string) => ({ contains: q, mode: 'insensitive' as const });

/** Order number, client, profile, or a person on the order (the assignee or the sheet's Sales person). */
const searchWhere = (raw: string | undefined): W => {
  const q = searchTerm(raw);
  return q
    ? {
        OR: [
          { orderNumber: contains(q) },
          { project: { orderNumber: contains(q) } },
          { project: { clientUserId: contains(q) } },
          { project: { profileName: contains(q) } },
          { assignee: { fullName: contains(q) } },
          { project: { salesPerson: { fullName: contains(q) } } },
        ],
      }
    : {};
};

/**
 * The orders of a service line: those of its teams (main or, ADR 0142, extra team of the project, the same rule as the
 * Team filter), and the orders with no team that belong to it.
 */
const lineWhere = async (ctx: FlowCtx, lineId: string): Promise<W> => {
  const teams = [...ctx.tree.values()].filter((n) => n.type === 'TEAM' && lineOfTeam(ctx.tree, n.id) === lineId).map((n) => n.id);
  return { OR: [teamOrderWhere(teams), { project: extraTeamWhere(teams) }, { AND: [NO_TEAM_WHERE, { project: (await ctx.matcher()).where([lineId], false) }] }] };
};

export const filtersWhere = async (ctx: FlowCtx, q: Partial<OrdersQuery>): Promise<W> => ({
  AND: [
    ctx.where,
    q.status ? statusWhere(q.status) : {},
    q.serviceLineId ? await lineWhere(ctx, q.serviceLineId) : {},
    q.teamId ? teamFilterWhere(q.teamId) : {},
    q.assigneeId ? { assigneeId: q.assigneeId } : {},
    q.profileId ? { project: { profileId: q.profileId } } : {},
    q.from || q.to ? { startDate: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } } : {},
    searchWhere(q.q || undefined),
  ],
});

export const listOrders = async (actor: Actor, tree: OrgTree, raw: unknown, now: Date = new Date()) => {
  const q = querySchema.parse(raw);
  const ctx = await flowCtx(actor, tree, now);
  await checkOrderFilters(ctx, q);
  const filters = await filtersWhere(ctx, q);
  const where = (tab: OrdersTab): W => ({ AND: [filters, tabWhere(tab, now)] });
  const [orders, ...counts] = await Promise.all([
    prisma.order.findMany({
      where: where(q.tab),
      // ADR 0104: BDT orders have no due date, so the newest comes first.
      orderBy: isBdtMember(actor, tree) ? [{ createdAt: 'desc' }, { id: 'asc' }] : q.tab === 'delivered' ? [{ deadlineAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }] : DUE_FIRST,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      select: rowSelect,
    }),
    ...ORDERS_TABS.map((tab) => prisma.order.count({ where: where(tab) })),
  ]);
  const tabs = Object.fromEntries(ORDERS_TABS.map((tab, i) => [tab, counts[i]])) as Record<OrdersTab, number>;
  const total = tabs[q.tab];
  return { rows: (await buildRows(ctx, orders)).map((b) => b.row), meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit), tabs } };
};

/** GET /flow/orders?tab=&status=&serviceLineId=&teamId=&assigneeId=&profileId=&from=&to=&q=&page=&limit= */
export const ordersHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const out = await listOrders(actor, tree, req.query);
  res.status(200).json({ success: true, message: 'Orders', data: out.rows, meta: out.meta });
});
