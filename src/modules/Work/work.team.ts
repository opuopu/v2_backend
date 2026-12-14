import { ancestorsOf, departmentKindOf, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { queueFanout } from '../Notification/notification.fanout';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { actingSide, canChangeTeam, workScope } from './work.access';
import { projectNotice } from './work.notify';
import { logEvent } from './work.actions';
import { getProject, loadProject, sidesOf } from './work.service';
import { CLOSED_STAGES } from './work.stage';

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
    // ADR 0075: the open orders (the Operation work) move with the project. The old team's assignee leaves, so the
    // order waits in the new team's New / Unassigned list for its Lead. Delivered or Done orders keep their team.
    const moving = await tx.order.findMany({ where: { projectId, opsStage: { notIn: [...CLOSED_STAGES] } }, select: { id: true, assigneeId: true, deliveredByTeamId: true } });
    for (const o of moving) {
      await tx.order.update({ where: { id: o.id }, data: { deliveredByTeamId: teamId, deliveredBy: team.name, assigneeId: null, assignedAt: null } });
      await writeAudit(tx, {
        entity: 'ORDER',
        entityId: o.id,
        action: 'UPDATE',
        actorId: actor.id,
        changes: { deliveredByTeamId: { from: o.deliveredByTeamId, to: teamId }, assigneeId: { from: o.assigneeId, to: null } },
        meta: { projectId, reason: 'team changed in the portal' },
      });
    }
    // ADR 0096: the old team's people on the project (order assignees, project assignees, helpers) keep the thread by
    // default; each may press Leave thread. Saved after the new team's notice below, so they are not told
    // "New project assigned".
    const helpers = await tx.projectHelper.findMany({ where: { projectId }, select: { userId: true } });
    const keep = [...new Set([...ended.map((a) => a.userId), ...moving.map((o) => o.assigneeId), ...helpers.map((h) => h.userId)].filter((id): id is string => !!id))];
    await logEvent(tx, {
      projectId,
      type: 'TEAM_CHANGED',
      actorId: actor.id,
      side,
      meta: { fromTeamId, toTeamId: teamId, fromTeamName: p.team?.name ?? null, toTeamName: team.name },
    }, now);
    // ADR 0043 / T-281: the new team (members, Lead) through workNotice, the actor excepted; Managers only for escalations.
    const notice = (
      await projectNotice(tx, tree, projectId, {
        type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
        to: ['OPERATION'],
        fromSide: null,
        actorId: actor.id,
        popup: true,
        extra: { fromTeamId, toTeamId: teamId, message: `New project assigned: ${p.name}` },
      }, now)
    ).publish;
    if (keep.length > 0) {
      await tx.projectFollower.createMany({ data: keep.map((userId) => ({ projectId, userId, fromTeamId })), skipDuplicates: true });
    }
    // Corner case #10: the old helper rows end; the people keep only the thread (as followers above).
    await tx.projectHelper.deleteMany({ where: { projectId } });
    return notice;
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
