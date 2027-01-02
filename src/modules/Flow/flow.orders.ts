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
import AppError from '../../errors/AppError';
import { extraTeamWhere } from '../Work/work.access';
import { assignedToWhere } from '../Work/work.assignees';

// ADR 0102: the Orders page (GET /flow/orders). Every role reads the same list, cut to their own scope (flow.scope.ts).
// `meta.tabs` counts each tab with the same filters and search as the rows, so a tab's number is its list.

export const PAGE_SIZE = 30;
const uuid = z.string().uuid();
const querySchema = z.object({
  /** `cancelled` only with an earlier month (ADR 0154). */
  tab: z.enum(['cancelled', ...ORDERS_TABS] as [OrdersTab | 'cancelled', ...(OrdersTab | 'cancelled')[]]).default('open'),
  status: z.enum(STATUS_KEYS as [StatusKey, ...StatusKey[]]).optional(),
  serviceLineId: uuid.optional(),
  teamId: uuid.optional(),
  assigneeId: uuid.optional(),
  profileId: uuid.optional(),
  /** The order date, both days included. */
  from: dayParam,
  to: dayParam,
  q: z.string().trim().max(100).optional(),
  /** Month filter: a KAM month of Settings › KAM sheet as YYYY-MM; left out, the current one. */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Pick a month from the list').optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE).default(PAGE_SIZE),
});
export type OrdersQuery = z.infer<typeof querySchema>;

type W = Prisma.OrderWhereInput;
const contains = (q: string) => ({ contains: q, mode: 'insensitive' as const });

/** Order number, client, profile, or a person on the order (a member or the sheet's Sales person). */
const searchWhere = (raw: string | undefined): W => {
  const q = searchTerm(raw);
  return q
    ? {
        OR: [
          { orderNumber: contains(q) },
          { project: { orderNumber: contains(q) } },
          { project: { clientUserId: contains(q) } },
          { project: { profileName: contains(q) } },
          { assignees: { some: { user: { fullName: contains(q) } } } },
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
    q.assigneeId ? assignedToWhere(q.assigneeId) : {},
    q.profileId ? { project: { profileId: q.profileId } } : {},
    q.from || q.to ? { startDate: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } } : {},
    searchWhere(q.q || undefined),
  ],
});

/** "2026-12" of a month's first day. */
const monthKey = (d: Date) => d.toISOString().slice(0, 7);

/**
 * Month filter: the KAM months registered in Settings › KAM sheet, newest first, no later than the current one. The
 * current one is marked. GET /flow/months
 */
export const listMonths = async () => {
  const sources = await prisma.sheetSource.findMany({ orderBy: [{ month: 'desc' }, { createdAt: 'desc' }], select: { month: true, isCurrent: true } });
  const current = sources.find((s) => s.isCurrent)?.month ?? null;
  const seen = new Set<string>();
  return sources
    .filter((s) => !current || s.month <= current)
    .flatMap((s) => {
      const key = monthKey(s.month);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ month: key, current: !!current && key === monthKey(current) }];
    });
};

/**
 * Month filter: orders of an earlier month are those last read from that month's tab (an order still in the current
 * tab has moved to it, so no order is in two months). Null for the current month, which keeps the usual rule.
 */
const earlierMonthWhere = async (month: string | undefined): Promise<W | null> => {
  if (!month) return null;
  const at = new Date(`${month}-01T00:00:00.000Z`);
  const source = await prisma.sheetSource.findFirst({ where: { month: at }, orderBy: [{ isCurrent: 'desc' }, { createdAt: 'desc' }], select: { id: true, isCurrent: true } });
  if (!source) throw new AppError(400, 'Pick a month from the list');
  // Cancelled orders of that month are listed too, under their own tab and in All.
  return source.isCurrent ? null : { sourceId: source.id };
};

/** Search finds an order of any month: the usual rule without the tab part. */
const anyMonthWhere: W = { kamStatus: { not: 'CANCELLED' } };

export const listOrders = async (actor: Actor, tree: OrgTree, raw: unknown, now: Date = new Date()) => {
  const q = querySchema.parse(raw);
  const base = await flowCtx(actor, tree, now);
  const searching = !!searchTerm(q.q);
  const month = searching ? null : await earlierMonthWhere(q.month);
  const earlier = searching ? anyMonthWhere : month;
  if (q.tab === 'cancelled' && !month) throw new AppError(400, 'Cancelled orders are listed for an earlier month only');
  // Same scope for every role; only the month part of the base rule changes.
  const ctx: FlowCtx = earlier ? { ...base, where: { AND: [earlier, base.scopeWhere] } } : base;
  await checkOrderFilters(ctx, q);
  const filters = await filtersWhere(ctx, q);
  // An earlier month: All also holds its Cancelled orders, which have their own tab; every other tab leaves them out.
  const tabRule = (tab: OrdersTab | 'cancelled'): W =>
    !month ? tabWhere(tab as OrdersTab, now) : tab === 'cancelled' ? { kamStatus: 'CANCELLED' } : tab === 'all' ? {} : { AND: [{ kamStatus: { not: 'CANCELLED' } }, tabWhere(tab, now)] };
  const tabList: (OrdersTab | 'cancelled')[] = month ? [...ORDERS_TABS, 'cancelled'] : [...ORDERS_TABS];
  const where = (tab: OrdersTab | 'cancelled'): W => ({ AND: [filters, tabRule(tab)] });
  const [orders, ...counts] = await Promise.all([
    prisma.order.findMany({
      where: where(q.tab),
      // ADR 0104: BDT orders have no due date, so the newest comes first.
      orderBy: isBdtMember(actor, tree) ? [{ createdAt: 'desc' }, { id: 'asc' }] : q.tab === 'delivered' || q.tab === 'cancelled' ? [{ deadlineAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }] : DUE_FIRST,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      select: rowSelect,
    }),
    ...tabList.map((tab) => prisma.order.count({ where: where(tab) })),
  ]);
  const tabs = Object.fromEntries(tabList.map((tab, i) => [tab, counts[i]])) as Record<OrdersTab | 'cancelled', number>;
  const total = tabs[q.tab];
  return { rows: (await buildRows(ctx, orders)).map((b) => b.row), meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit), tabs } };
};

export const monthsHandler = catchAsync(async (_req: Request, res) => {
  res.status(200).json({ success: true, message: 'Months', data: await listMonths() });
});

/** GET /flow/orders?tab=&status=&serviceLineId=&teamId=&assigneeId=&profileId=&from=&to=&q=&month=&page=&limit= */
export const ordersHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const out = await listOrders(actor, tree, req.query);
  res.status(200).json({ success: true, message: 'Orders', data: out.rows, meta: out.meta });
});
