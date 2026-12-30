import { prisma } from '../../lib/prisma';
import { teamOf } from './flow.rows';

// 2026-12-30 ("Needs a team"): the reason a row waits, the sync issue of a service with no service line, and who gave
// an order its team while a Manager had the "Choose team" dialog open. No access checks here; the callers have them.

/** The Why of an order whose service maps to no service line, or to more than one. */
export const noLineWhy = (category: string | null): string => `Service "${category?.trim() ?? ''}" has no service line. Super Admin chooses.`;

/** Why the order waits for a team: no service line, a Delivered By that is no portal team, a repeat client, or a blank Delivered By. */
export const whyOf = (o: { hasLine: boolean; category: string | null; deliveredBy: string | null; earlierTeam: { name: string } | null }): string => {
  if (!o.hasLine) return noLineWhy(o.category);
  const text = o.deliveredBy?.trim();
  if (text) return `Sheet says "${text}", not a portal team`;
  if (o.earlierTeam) return `Repeat client: last order by ${o.earlierTeam.name}`;
  return 'Delivered By is empty';
};

/**
 * Raises one sync issue (BAD_VALUE, the existing reason for a value the portal cannot use) per sheet row of an order
 * whose service has no service line. An issue that already exists for the row, open or resolved, is left as it is, so
 * loading the dashboard again never makes a second one. Orders made in the portal (no sheet row) are skipped.
 */
export const raiseNoLineIssues = async (orders: { sourceId: string | null; sheetRow: number | null; orderNumber: string | null; orderKey: string; category: string | null }[]): Promise<void> => {
  const data = orders.flatMap((o) =>
    o.sourceId && o.sheetRow !== null
      ? [{ sourceId: o.sourceId, sheetRow: o.sheetRow, reason: 'BAD_VALUE' as const, orderNumber: o.orderNumber ?? o.orderKey, detail: noLineWhy(o.category), rawRow: { cells: [], employeeId: '' } }]
      : [],
  );
  if (data.length === 0) return;
  try {
    await prisma.syncIssue.createMany({ data, skipDuplicates: true });
  } catch (err) {
    // The dashboard never fails for this.
    console.warn('Raising the no-service-line sync issues failed', (err as Error).message);
  }
};

/**
 * `Already given to {team} by {name}` when the order has a team now, else null. The name is whoever wrote the latest
 * team event of the order: "KAM sheet" for the sync (no actor), "someone" when no event says it.
 */
export const alreadyGiven = async (orderId: string): Promise<string | null> => {
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { deliveredByTeamId: true, deliveredBy: true, project: { select: { teamId: true } } } });
  const teamId = o ? teamOf(o) : null;
  if (!teamId) return null;
  const [team, event] = await Promise.all([
    prisma.orgUnit.findUnique({ where: { id: teamId }, select: { name: true } }),
    prisma.workEvent.findFirst({ where: { orderId, type: { in: ['TEAM_CHANGED', 'TEAM_ASSIGNED'] } }, orderBy: { id: 'desc' }, select: { type: true, actorId: true, actor: { select: { fullName: true } } } }),
  ]);
  const by = !event ? 'someone' : event.type === 'TEAM_ASSIGNED' || !event.actorId ? 'KAM sheet' : (event.actor?.fullName ?? 'someone');
  return `Already given to ${team?.name ?? 'a team'} by ${by}`;
};
