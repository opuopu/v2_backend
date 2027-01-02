import type { Prisma } from '../../../generated/prisma/client';

// ADR 0158: the portal owns the team. Whenever an order gets a main team (portal or sync), its team waits to be written
// to the row's Delivered By on the next write-back, and an NRA order becomes WIP here and in the sheet's Order status.
// The marks stay until a write works, so a failed write retries on every sync and the sheet's old value never wins.

type Tx = Prisma.TransactionClient;

/** The Portal Bot line for an order the sheet gives no Instruction Sheet yet. */
export const NO_SHEET_LINE = 'Instruction sheet not found. Sales, please add it in the KAM sheet.';

/** Call inside the transaction that gave the order its team. Never changes any other status. */
export const onOrderTeamGiven = async (tx: Tx, orderId: string, now: Date = new Date()): Promise<void> => {
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { projectId: true, kamStatus: true, orderNumber: true, orderKey: true } });
  if (!o) return;
  if (o.kamStatus !== 'NRA') {
    await tx.order.update({ where: { id: orderId }, data: { kamTeamPending: true } });
    return;
  }
  await tx.order.update({ where: { id: orderId }, data: { kamTeamPending: true } });
  await toWip(tx, orderId, o, now);
};

/** NRA to WIP in the portal; the write-back puts WIP in the sheet's Order status (retried until it works). */
const toWip = async (tx: Tx, orderId: string, o: { projectId: string; orderNumber: string | null; orderKey: string }, now: Date): Promise<void> => {
  await tx.order.update({ where: { id: orderId }, data: { kamStatus: 'WIP', kamStatusPending: true } });
  await tx.workEvent.create({
    data: { projectId: o.projectId, orderId, type: 'KAM_STATUS', meta: { orderId, orderNumber: o.orderNumber ?? o.orderKey, from: 'NRA', to: 'WIP' }, createdAt: now },
  });
  // The thread follows its current order's status.
  const p = await tx.project.findUnique({ where: { id: o.projectId }, select: { status: true, currentOrderId: true } });
  if (p && p.status === 'NRA' && (p.currentOrderId === orderId || p.currentOrderId === null)) {
    await tx.project.update({ where: { id: o.projectId }, data: { status: 'WIP' } });
  }
};

/**
 * Every sync: an order in the current tab that is NRA in the portal and has a team becomes WIP, here and in the sheet.
 * Orders with no team stay NRA; no other status is touched. Returns the orders changed.
 */
export const promoteTeamedNra = async (tx: Tx, projectIds: string[], orderKeys: ReadonlySet<string>, keyOf: (k: string) => string, now: Date = new Date()): Promise<string[]> => {
  if (projectIds.length === 0) return [];
  const list = await tx.order.findMany({
    where: { projectId: { in: projectIds }, kamStatus: 'NRA', OR: [{ deliveredByTeamId: { not: null } }, { project: { teamId: { not: null } } }] },
    select: { id: true, projectId: true, orderNumber: true, orderKey: true, deliveredBy: true, project: { select: { team: { select: { name: true } } } } },
  });
  const done: string[] = [];
  for (const o of list) {
    if (!orderKeys.has(keyOf(o.orderKey))) continue;
    await toWip(tx, o.id, o, now);
    console.info(`NRA → WIP: ${o.orderNumber ?? o.orderKey} (${o.project.team?.name ?? o.deliveredBy ?? 'team'})`);
    done.push(o.id);
  }
  return done;
};
