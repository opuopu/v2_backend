import type { ProjectStatusValue } from '../Sync/kam.values';

// ADR 0060 §2: orders. Shared by the backfill (T-269) and the job that adds orders (T-270).

export { normaliseOrderKey, normaliseOrderNumber, orderKeyOf, tipMainKeyOf } from '../Sync/kam.mirror';

/** Delivered and Cancelled close an order; it leaves the board (opsStage DONE). */
export const isClosedStatus = (status: ProjectStatusValue | string): boolean => status === 'DELIVERED' || status === 'CANCELLED';

/** One sheet row of an order, already read. */
export type PhaseRow = {
  sheetRow: number;
  orderNumber: string | null;
  orderDate: Date | null;
  status: ProjectStatusValue | null;
  deadlineAt: Date | null;
  instructionUrl: string | null;
  deliveredBy: string | null;
  valueCents: bigint | null;
};

export type MergedOrder = {
  latest: PhaseRow;
  status: ProjectStatusValue | null;
  startDate: Date | null;
  deadlineAt: Date | null;
  instructionUrl: string | null;
  deliveredBy: string | null;
  /** Sum of Delivered Amount over the rows; null when no row has an amount. */
  valueCents: bigint | null;
};

/**
 * Q1/Q2: rows repeating an Order Number in one project are one order. Status, dates, sheet and Delivered By come from
 * the row with the latest Incoming Date (a later sheet row wins a tie, a row with no date loses); value is the sum
 * of Delivered Amount.
 */
export const mergePhases = (rows: readonly PhaseRow[]): MergedOrder => {
  if (rows.length === 0) throw new Error('mergePhases needs at least one row');
  const sorted = [...rows].sort((a, b) => a.sheetRow - b.sheetRow);
  let latest = sorted[0];
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const r of sorted) {
    const at = r.orderDate ? r.orderDate.getTime() : Number.NEGATIVE_INFINITY;
    if (at >= latestAt) {
      latest = r;
      latestAt = at;
    }
  }
  const amounts = rows.map((r) => r.valueCents).filter((v): v is bigint => v !== null);
  return {
    latest,
    status: latest.status,
    startDate: latest.orderDate,
    deadlineAt: latest.deadlineAt,
    instructionUrl: latest.instructionUrl,
    deliveredBy: latest.deliveredBy,
    valueCents: amounts.length === 0 ? null : amounts.reduce((a, b) => a + b, BigInt(0)),
  };
};

/**
 * ADR 0060 §2.4: the newest order (start date, then creation) whose KAM status is not Delivered or Cancelled; if
 * every order is closed, the newest order. Null for no orders.
 */
export const pickCurrentOrder = <T extends { id: string; kamStatus: string; startDate: Date | null; createdAt: Date }>(orders: readonly T[]): T | null => {
  if (orders.length === 0) return null;
  const newestFirst = [...orders].sort((a, b) => {
    const sa = a.startDate ? a.startDate.getTime() : Number.NEGATIVE_INFINITY;
    const sb = b.startDate ? b.startDate.getTime() : Number.NEGATIVE_INFINITY;
    if (sa !== sb) return sb - sa;
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
  return newestFirst.find((o) => !isClosedStatus(o.kamStatus)) ?? newestFirst[0];
};
