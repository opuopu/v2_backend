import { ancestorsOf, departmentKindOf, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { readSheetTab } from '../../lib/google/readTab';
import { PgRateLimitStore } from '../../lib/pgRateLimitStore';
import { prisma } from '../../lib/prisma';
import { createRateLimiter, FallbackRateLimitStore, MemoryRateLimitStore } from '../../lib/rateLimiter';
import { queueFanout } from '../Notification/notification.fanout';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { runKamSync, type SyncDeps, type SyncTrigger } from '../Sync/kam.sync';
import { actingSide, canChangeTeam, workScope } from './work.access';
import { projectNotice } from './work.notify';
import { logEvent } from './work.actions';
import { getProject, loadProject, sidesOf } from './work.service';

// ADR 0035: change team in the portal, manual refresh with a per-user limit, and the sync status.

const RACED = 'Someone else just changed this. Refresh the project.';
export const UNREACHABLE = "Couldn't reach the KAM sheet. Showing saved data.";
/** "failingSince" shows once the runs since the last success have failed for longer than this. */
export const FAILING_AFTER_MS = 10 * 60 * 1000;

// One manual sync per user every 30 s, across "Refresh all" and a project's refresh. The counter lives in
// rate_limit_counters (ADR 0015), so it holds across API processes and is counted before the run starts.
export const MANUAL_SYNC_LIMIT = { max: 1, windowMs: 30 * 1000 };
export const manualSyncStore = new FallbackRateLimitStore(new PgRateLimitStore(prisma), new MemoryRateLimitStore());
const manualSyncLimiter = createRateLimiter(manualSyncStore, MANUAL_SYNC_LIMIT);
export const manualSyncKey = (userId: string) => `work-sync:${userId}`;

const syncDeps: SyncDeps = { readTab: readSheetTab };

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

export const changeTeam = async (actor: Actor, tree: OrgTree, projectId: string, teamId: string) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  const sides = sidesOf(p);
  if (!canChangeTeam(actor, scope, sides)) throw new AppError(403, 'You are not allowed to change the team of this project');

  const node = tree.get(teamId);
  const serviceLineId = node && node.type === 'TEAM' && node.isActive && departmentKindOf(tree, teamId) === 'OPERATION' ? serviceLineOf(tree, teamId) : null;
  if (!serviceLineId) throw new AppError(400, 'Pick an Operation team');
  if (p.teamId === teamId) throw new AppError(400, 'The project is already with this team');
  const team = await prisma.orgUnit.findUniqueOrThrow({ where: { id: teamId }, select: { name: true } });

  const side = actingSide(actor, scope, sides);
  const now = new Date();
  const fromTeamId = p.teamId;
  const publish = await prisma.$transaction(async (tx) => {
    // Guarded on the team read above, so two people changing it at once cannot both win.
    const { count } = await tx.project.updateMany({
      where: { id: projectId, teamId: fromTeamId },
      data: { teamId, serviceLineId, deliveredBy: team.name },
    });
    if (count !== 1) throw new AppError(409, RACED);
    await writeAudit(tx, {
      entity: 'PROJECT',
      entityId: projectId,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { teamId: { from: fromTeamId, to: teamId } },
      meta: { reason: 'team changed in the portal' },
    });
    // As when the sheet used to move a project: the old team's assignments end.
    const ended = await tx.projectAssignee.findMany({ where: { projectId }, select: { id: true, userId: true } });
    if (ended.length > 0) {
      await tx.projectAssignee.deleteMany({ where: { projectId } });
      for (const a of ended) {
        await writeAudit(tx, {
          entity: 'PROJECT_ASSIGNEE',
          entityId: a.id,
          action: 'DELETE',
          actorId: actor.id,
          changes: { projectId, userId: a.userId },
          meta: { reason: 'team changed in the portal', fromTeamId, toTeamId: teamId },
        });
      }
    }
    await logEvent(tx, {
      projectId,
      type: 'TEAM_CHANGED',
      actorId: actor.id,
      side,
      meta: { fromTeamId, toTeamId: teamId, fromTeamName: p.team?.name ?? null, toTeamName: team.name },
    }, now);
    // ADR 0043: the new team's whole side (members, Lead, Manager) through workNotice, the actor excepted.
    return (
      await projectNotice(tx, tree, projectId, {
        type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
        to: ['OPERATION'],
        fromSide: null,
        actorId: actor.id,
        popup: true,
        extra: { fromTeamId, toTeamId: teamId, message: `New project assigned: ${p.name}` },
      }, now)
    ).publish;
  });

  await publish();
  await syncProjectGroupSafely(projectId);
  const teams = [teamId, ...(fromTeamId ? [fromTeamId] : [])];
  const members = await prisma.membership.findMany({ where: { unitId: { in: teams } }, select: { userId: true, unitId: true } });
  for (const t of teams) await queueFanout({ userIds: members.filter((m) => m.unitId === t).map((m) => m.userId), event: { type: 'projects_changed', teamId: t } });
  // An Operation manager who placed a no-team project in a team outside their scope no longer sees it.
  const project = await getProject(actor, tree, projectId, { peek: true }).catch((err) => {
    if (err instanceof AppError && err.statusCode === 404) return null;
    throw err;
  });
  return { teamId, teamName: team.name, project };
};

// ───────────────────────── Refresh ─────────────────────────

export type RefreshResult = { ok: boolean; created: number; filled: number; rowsRead: number; errors: number; message: string | null };

const runManual = async (actor: Actor, trigger: SyncTrigger): Promise<RefreshResult> => {
  const { allowed, retryAfterSeconds } = await manualSyncLimiter.consume(manualSyncKey(actor.id));
  if (!allowed) throw new AppError(429, `Please wait ${retryAfterSeconds} seconds before refreshing again`);
  const zero = { created: 0, filled: 0, rowsRead: 0, errors: 0 };
  try {
    const outcome = await runKamSync(syncDeps, { trigger, userId: actor.id });
    if (outcome.status === 'no-source') return { ok: false, ...zero, message: 'No KAM sheet is registered for this month' };
    if (outcome.status === 'failed') return { ok: false, created: outcome.created, filled: outcome.filled, rowsRead: outcome.rowsRead, errors: outcome.errors, message: UNREACHABLE };
    return { ok: true, created: outcome.created, filled: outcome.filled, rowsRead: outcome.rowsRead, errors: outcome.errors, message: null };
  } catch (err) {
    // The run logs its own failures; anything else still answers with the saved data, never a 500.
    console.error('Manual KAM sync failed', (err as Error).message);
    return { ok: false, ...zero, message: UNREACHABLE };
  }
};

const requireWriter = (actor: Actor) => {
  if (!isWriter(actor)) throw new AppError(403, 'You can only view My Work');
};

/** "Refresh all": one full sync now. */
export const syncAll = async (actor: Actor): Promise<RefreshResult> => {
  requireWriter(actor);
  return runManual(actor, 'MANUAL');
};

/** One full sync now, then the project as it is after the sync. */
export const refreshProject = async (actor: Actor, tree: OrgTree, projectId: string) => {
  requireWriter(actor);
  await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  const result = await runManual(actor, 'PROJECT');
  return { ...result, project: await getProject(actor, tree, projectId, { peek: true }) };
};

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
