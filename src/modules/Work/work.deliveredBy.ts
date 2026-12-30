import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { ancestorsOf } from '../../authz/rules';
import type { OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import type { KeyRow } from '../Sync/kam.plan';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { orderGroupsOf, type Group } from './work.orderSync';
import { isClosedStatus, normaliseOrderKey, normaliseOrderNumber, tipMainKeyOf } from './work.orders';
import { moveToTeam } from './work.thread';

// Needs-a-team, section C: the KAM sync reads the main order's Delivered By.
//   - the order has no team and the sheet names an Operation team: the team is given the same way as Choose team
//     (moveToTeam, "team read from the KAM sheet", no person as actor, so screens show the KAM sheet);
//   - the same team: nothing; another team: the portal team stays and one sync issue says so, cleared when they match;
//   - an empty Delivered By never removes or changes a team; with no team, only the shown text follows the sheet.
// Tip rows (`_…`) keep their own rule (work.tips.ts).

type Tx = Prisma.TransactionClient;

/** One spelling of a team name or Delivered By text: trimmed, single spaces, lower case. */
export const normaliseTeamName = (text: string | null | undefined): string => normaliseAliasText(text ?? '');

export const DIFFERS_PREFIX = 'Delivered By in the sheet (';
export const differsLine = (sheetTeam: string, portalTeam: string) => `${DIFFERS_PREFIX}${sheetTeam}) differs from the portal team (${portalTeam})`;

export type TeamOrder = {
  id: string;
  orderKey: string;
  orderNumber: string | null;
  deliveredBy: string | null;
  deliveredByTeamId: string | null;
  kamStatus: string;
  createdAt: Date;
  projectId: string;
  project: { projectKey: string; teamId: string | null; clientUserId: string };
};

export type DiffersIssue = { id: string; orderNumber: string | null; detail: string | null; resolvedAt: Date | null };

export type DeliveredByStep =
  | { kind: 'assign'; order: TeamOrder; group: Group; team: { teamId: string; serviceLineId: string } }
  | { kind: 'text'; order: TeamOrder; group: Group; text: string | null }
  | { kind: 'differ'; order: TeamOrder; group: Group; detail: string; staleIds: string[] }
  | { kind: 'match'; order: TeamOrder; group: Group; openIds: string[] };

export type DeliveredByContext = {
  /** Team id to name, for the sync issue's words. */
  teamNames: ReadonlyMap<string, string>;
  /** The "differs" sync issues of this tab, open or resolved. */
  issues: readonly DiffersIssue[];
};

/** Each main order of these projects with its sheet rows (the oldest order of a key wins, as in planOrders). */
export const pairOrders = (orders: readonly TeamOrder[], rowsByProject: ReadonlyMap<string, readonly KeyRow[]>): { order: TeamOrder; group: Group }[] => {
  const byKey = new Map<string, TeamOrder>();
  for (const o of [...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const k = `${o.project.projectKey}\n${normaliseOrderKey(o.orderKey)}`;
    if (!byKey.has(k)) byKey.set(k, o);
  }
  const out: { order: TeamOrder; group: Group }[] = [];
  for (const [projectKey, rows] of rowsByProject) {
    for (const g of orderGroupsOf(rows)) {
      if (tipMainKeyOf(g.key)) continue;
      const order = byKey.get(`${projectKey}\n${g.key}`);
      if (order) out.push({ order, group: g });
    }
  }
  return out;
};

/** What the sheet's Delivered By asks of each order. No database. */
export const planDeliveredBy = (pairs: readonly { order: TeamOrder; group: Group }[], ctx: DeliveredByContext): DeliveredByStep[] => {
  const steps: DeliveredByStep[] = [];
  const issuesOf = (g: Group) => ctx.issues.filter((i) => i.orderNumber && normaliseOrderNumber(i.orderNumber) === g.key);
  for (const { order, group: g } of pairs) {
    if (tipMainKeyOf(normaliseOrderKey(order.orderKey))) continue;
    const text = g.latest.deliveredBy?.trim() || null;
    const sheetTeam = text ? g.latest.team : null;
    const portalTeam = order.deliveredByTeamId ?? order.project.teamId;
    if (!portalTeam) {
      if (sheetTeam && !isClosedStatus(g.merged.status ?? order.kamStatus)) steps.push({ kind: 'assign', order, group: g, team: sheetTeam });
      else if (!sheetTeam && normaliseTeamName(text) !== normaliseTeamName(order.deliveredBy)) steps.push({ kind: 'text', order, group: g, text });
      continue;
    }
    // An empty or unknown Delivered By never changes a team chosen in the portal.
    if (!sheetTeam) continue;
    const mine = issuesOf(g);
    if (sheetTeam.teamId === portalTeam) {
      const openIds = mine.filter((i) => !i.resolvedAt).map((i) => i.id);
      if (openIds.length) steps.push({ kind: 'match', order, group: g, openIds });
      continue;
    }
    const detail = differsLine(ctx.teamNames.get(sheetTeam.teamId) ?? sheetTeam.teamId, ctx.teamNames.get(portalTeam) ?? portalTeam);
    // Raised once: a person who resolved it is not asked again while nothing changed.
    if (mine.some((i) => i.detail === detail)) continue;
    steps.push({ kind: 'differ', order, group: g, detail, staleIds: mine.filter((i) => !i.resolvedAt).map((i) => i.id) });
  }
  return steps;
};

/** Reads the orders, team names and issues the planner needs for these sheet rows (by project key). */
export const loadDeliveredByPlan = async (sourceId: string, rowsByProject: ReadonlyMap<string, readonly KeyRow[]>): Promise<DeliveredByStep[]> => {
  if (rowsByProject.size === 0) return [];
  const orders = await prisma.order.findMany({
    where: { project: { projectKey: { in: [...rowsByProject.keys()] } } },
    select: {
      id: true,
      orderKey: true,
      orderNumber: true,
      deliveredBy: true,
      deliveredByTeamId: true,
      kamStatus: true,
      createdAt: true,
      projectId: true,
      project: { select: { projectKey: true, teamId: true, clientUserId: true } },
    },
  });
  const pairs = pairOrders(orders, rowsByProject);
  if (pairs.length === 0) return [];
  const teamIds = new Set<string>();
  for (const { order, group } of pairs) {
    for (const id of [order.deliveredByTeamId, order.project.teamId, group.latest.team?.teamId]) if (id) teamIds.add(id);
  }
  const [units, issues] = await Promise.all([
    teamIds.size ? prisma.orgUnit.findMany({ where: { id: { in: [...teamIds] } }, select: { id: true, name: true } }) : Promise.resolve([]),
    prisma.syncIssue.findMany({ where: { sourceId, reason: 'BAD_VALUE', detail: { startsWith: DIFFERS_PREFIX } }, select: { id: true, orderNumber: true, detail: true, resolvedAt: true } }),
  ]);
  return planDeliveredBy(pairs, { teamNames: new Map(units.map((u) => [u.id, u.name])), issues });
};

const labelOf = (s: DeliveredByStep) => s.group.merged.latest.orderNumber ?? s.order.orderNumber ?? s.order.orderKey;

/** One step, inside a transaction that holds the KAM lock. Returns what to send after the commit, or null when skipped. */
export const applyDeliveredByStep = async (tx: Tx, tree: OrgTree, sourceId: string, step: DeliveredByStep, now: Date, tabRows?: readonly string[][]): Promise<(() => Promise<void>) | null> => {
  if (step.kind === 'assign') {
    // Read again under the lock: a person may have chosen a team meanwhile.
    const fresh = await tx.order.findUnique({ where: { id: step.order.id }, select: { projectId: true, deliveredByTeamId: true, project: { select: { teamId: true } } } });
    if (!fresh || fresh.deliveredByTeamId || fresh.project.teamId) return null;
    const unit = await tx.orgUnit.findUnique({ where: { id: step.team.teamId }, select: { name: true } });
    const serviceLineId = step.team.serviceLineId || ancestorsOf(tree, step.team.teamId).find((n) => n.type === 'SERVICE_LINE')?.id;
    if (!unit || !serviceLineId) return null;
    const moved = await moveToTeam(tx, tree, { projectId: fresh.projectId, orderId: step.order.id, team: { id: step.team.teamId, name: unit.name, serviceLineId }, actorId: null, side: null, how: 'SHEET', now });
    return moved.publish;
  }
  if (step.kind === 'text') {
    const { count } = await tx.order.updateMany({ where: { id: step.order.id, deliveredByTeamId: null }, data: { deliveredBy: step.text } });
    return count ? async () => undefined : null;
  }
  if (step.kind === 'match') {
    await tx.syncIssue.updateMany({ where: { id: { in: step.openIds }, resolvedAt: null }, data: { resolvedAt: now } });
    return async () => undefined;
  }
  if (step.staleIds.length) await tx.syncIssue.updateMany({ where: { id: { in: step.staleIds }, resolvedAt: null }, data: { resolvedAt: now } });
  const sheetRow = step.group.latestSheetRow;
  const fields = { orderNumber: labelOf(step), detail: step.detail, resolvedAt: null };
  await tx.syncIssue.upsert({
    where: { sourceId_sheetRow_reason: { sourceId, sheetRow, reason: 'BAD_VALUE' } },
    create: { sourceId, sheetRow, reason: 'BAD_VALUE', ...fields, rawRow: { cells: [...(tabRows?.[sheetRow - 1] ?? [])], employeeId: step.group.latest.salesEmployeeId ?? '' } },
    update: fields,
  });
  return async () => undefined;
};

export type DeliveredByCounts = { assigned: number; differs: number; cleared: number; text: number; failed: number };

/** Each step in its own transaction under the KAM lock, so one failure never stops the rest. */
export const applyDeliveredBySteps = async (sourceId: string, steps: readonly DeliveredByStep[], now: Date, tabRows?: readonly string[][], log?: (line: string) => void): Promise<DeliveredByCounts> => {
  const counts: DeliveredByCounts = { assigned: 0, differs: 0, cleared: 0, text: 0, failed: 0 };
  if (steps.length === 0) return counts;
  const tree = await getOrgTree();
  for (const step of steps) {
    try {
      const publish = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
          return applyDeliveredByStep(tx, tree, sourceId, step, now, tabRows);
        },
        { timeout: 60_000, maxWait: 60_000 },
      );
      if (!publish) continue;
      if (step.kind === 'assign') counts.assigned++;
      else if (step.kind === 'differ') counts.differs++;
      else if (step.kind === 'match') counts.cleared++;
      else counts.text++;
      log?.(`${step.kind}: ${labelOf(step)}`);
      await publish().catch((err: Error) => console.error('Sending the Delivered By team notices failed', step.order.id, err.message));
    } catch (err) {
      counts.failed++;
      console.error('Reading Delivered By from KAM failed', step.order.id, (err as Error).message);
    }
  }
  return counts;
};

/** The KAM sync's part: plan and apply for the tab it has just read. */
export const syncDeliveredBy = async (sourceId: string, rowsByProject: ReadonlyMap<string, readonly KeyRow[]>, now: Date, tabRows?: readonly string[][]): Promise<DeliveredByCounts> =>
  applyDeliveredBySteps(sourceId, await loadDeliveredByPlan(sourceId, rowsByProject), now, tabRows);
