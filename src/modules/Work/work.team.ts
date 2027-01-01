import { ancestorsOf, departmentKindOf, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { actingSide, canChangeTeam, workScope } from './work.access';
import { getProject, loadProject, sidesOf } from './work.service';
import { moveToTeam } from './work.thread';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { runFill } from '../Sync/kam.writeBack';
import { readSheetTab, sheetCells } from '../../lib/google/readTab';

// ADR 0035: change team in the portal, manual refresh with a per-user limit, and the sync status.

const RACED = 'Someone else just changed this. Refresh the project.';
/** "failingSince" shows once the runs since the last success have failed for longer than this. */
export const FAILING_AFTER_MS = 10 * 60 * 1000;

// ───────────────────────── Change team ─────────────────────────

const serviceLineOf = (tree: OrgTree, teamId: string): string | null =>
  ancestorsOf(tree, teamId).find((n) => n.type === 'SERVICE_LINE')?.id ?? null;

/** Active Operation teams under a service line: the only teams a project can move to. */
export const teamChoices = async (tree: OrgTree) => {
  const rows = await prisma.orgUnit.findMany({ where: { type: 'TEAM', isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true } });
  return rows
    .filter((t) => departmentKindOf(tree, t.id) === 'OPERATION' && serviceLineOf(tree, t.id))
    .map((t) => ({ id: t.id, name: t.name, serviceLineId: serviceLineOf(tree, t.id) as string }));
};

/**
 * ADR 0106: gives one order (the current one, unless named) to another team, in that team's own thread with the
 * client. The old team loses it at once. `projectId` in the answer is the thread the order is in now.
 */
export const changeTeam = async (actor: Actor, tree: OrgTree, projectId: string, teamId: string, orderId?: string) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  const sides = sidesOf(p);
  // Naming an order is for callers that have already checked it (flow.team.ts).
  if (!orderId && !canChangeTeam(actor, scope, sides)) throw new AppError(403, 'You are not allowed to change the team of this project');

  const node = tree.get(teamId);
  const serviceLineId = node && node.type === 'TEAM' && node.isActive && departmentKindOf(tree, teamId) === 'OPERATION' ? serviceLineOf(tree, teamId) : null;
  if (!serviceLineId) throw new AppError(400, 'Pick an Operation team');
  if (!orderId && p.teamId === teamId && sides.teamId === teamId) throw new AppError(400, 'The project is already with this team');
  const team = await prisma.orgUnit.findUniqueOrThrow({ where: { id: teamId }, select: { name: true } });

  const side = actingSide(actor, scope, sides);
  const moved = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      // The team and the current order are read again under the lock, so two people changing it at once cannot both win.
      const fresh = await tx.project.findUnique({ where: { id: projectId }, select: { teamId: true, currentOrderId: true } });
      if (!fresh || fresh.teamId !== p.teamId) throw new AppError(409, RACED);
      return moveToTeam(tx, tree, { projectId, orderId: orderId ?? fresh.currentOrderId, team: { id: teamId, name: team.name, serviceLineId }, actorId: actor.id, side, how: 'PORTAL', now: new Date() });
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  await moved.publish();
  // ADR 0151: the order's empty Delivered By cell is filled within seconds, after the answer (it never fails the change).
  void runFill('team given', () => ({ readTab: readSheetTab, cells: sheetCells }), null, [moved.projectId]);
  // A Manager who gave the order to a team outside their own lines no longer sees it.
  const project = await getProject(actor, tree, moved.projectId, { peek: true }).catch((err) => {
    if (err instanceof AppError && err.statusCode === 404) return null;
    throw err;
  });
  return { teamId, teamName: team.name, projectId: moved.projectId, project };
};

// ADR 0058 §4.1: the manual full sync (POST /work/sync) and the per-project refresh that ran it are gone. A project
// fills its blanks through POST /work/projects/:id/kam-fill (work.kamFill.ts).

// ───────────────────────── Status ─────────────────────────

/**
 * `lastSuccessAt` for everyone. `failingSince` only for Super Admin, and only when every run since the last
 * success has failed for more than ten minutes.
 */
export const syncStatus = async (actor: Actor, now: Date = new Date()) => {
  const last = await prisma.syncRun.findFirst({ where: { ok: true, startedAt: { lte: now } }, orderBy: { startedAt: 'desc' }, select: { startedAt: true, finishedAt: true } });
  const lastSuccessAt = last ? (last.finishedAt ?? last.startedAt) : null;
  if (!isWriter(actor) || actor.systemRole !== 'SUPER_ADMIN') return { lastSuccessAt, failingSince: null };
  const firstFail = await prisma.syncRun.findFirst({
    where: { ok: false, startedAt: { lte: now, ...(last ? { gt: last.startedAt } : {}) } },
    orderBy: { startedAt: 'asc' },
    select: { startedAt: true },
  });
  const failing = !!firstFail && now.getTime() - firstFail.startedAt.getTime() > FAILING_AFTER_MS;
  return { lastSuccessAt, failingSince: failing ? firstFail.startedAt : null };
};
