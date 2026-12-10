import type { OpsStage, Prisma } from '../../../generated/prisma/client';
import { CLOSED_STAGES, isClosedStage } from './work.stage';

// ADR 0068 §2: the one Late rule of the app. Late is derived, never stored: the order's due date has passed and the
// stage is not Delivered or Done. The due date is the internal deadline, or the sheet deadline when no internal one is
// set. Due soon uses the same date: between now and 2 days ahead, so a late order is never due soon.
//
// Every screen reads this file, as a row check or as a where clause: My dashboard (work.mydesk.ts), the Manager's team
// table (work.dashboard.ts), My tickets and the thread header (work.tickets.ts, work.desk.ts), the My orders cards and
// the Needs attention list (work.desk.ts, work.attention.ts).

export const DUE_SOON_MS = 2 * 24 * 60 * 60 * 1000;

export type DueRow = { internalDeadlineAt: Date | null; deadlineAt: Date | null; opsStage: OpsStage | null };

/** The date an order is due: the internal deadline, else the sheet deadline. */
export const dueDateOf = (o: Pick<DueRow, 'internalDeadlineAt' | 'deadlineAt'>): Date | null => o.internalDeadlineAt ?? o.deadlineAt ?? null;

const open = (o: DueRow) => o.opsStage !== null && !isClosedStage(o.opsStage);

/** Late or not, the due date it was judged by, and by how much (0 when not late). A missing order is never late. */
export const orderLate = (o: DueRow | null, now: Date): { late: boolean; deadlineAt: Date | null; lateMs: number } => {
  const deadlineAt = o ? dueDateOf(o) : null;
  const lateMs = o && deadlineAt && open(o) ? now.getTime() - deadlineAt.getTime() : 0;
  return { late: lateMs > 0, deadlineAt, lateMs: Math.max(0, lateMs) };
};

export const isLateOrder = (o: DueRow, now: Date): boolean => orderLate(o, now).late;

/** Due soon: the due date is between now and 2 days ahead. A late order is never due soon. */
export const isDueSoon = (o: DueRow, now: Date): boolean => {
  const due = dueDateOf(o);
  return due !== null && open(o) && due.getTime() >= now.getTime() && due.getTime() <= now.getTime() + DUE_SOON_MS;
};

const dueWhere = (range: Prisma.DateTimeNullableFilter): Prisma.OrderWhereInput => ({
  opsStage: { notIn: [...CLOSED_STAGES] },
  OR: [{ internalDeadlineAt: range }, { internalDeadlineAt: null, deadlineAt: range }],
});

/** The same rule as `isLateOrder`, for a query. */
export const lateOrderWhere = (now: Date): Prisma.OrderWhereInput => dueWhere({ lt: now });
/** The same rule as `isDueSoon`, for a query. */
export const dueSoonOrderWhere = (now: Date): Prisma.OrderWhereInput => dueWhere({ gte: now, lte: new Date(now.getTime() + DUE_SOON_MS) });
