import type { Prisma } from '../../../generated/prisma/client';
import type { OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { queueFanout } from '../Notification/notification.fanout';
import type { Side } from './work.access';
import { logEvent } from './work.actions';
import { assigneeIdsOf, syncPrimaryAssignee } from './work.assignees';
import { noticeProjectSelect, workNotice } from './work.notify';

// ADR 0142: a project can have several Operation teams. Project.teamId stays the main team (KAM sync, reports and
// filters read it); the other teams are rows of project_extra_teams. Every team shares the project's one thread.

type Tx = Prisma.TransactionClient;
export type TeamRef = { id: string; name: string };

/** The project's extra teams, oldest first. */
export const extraTeamsOf = async (db: Tx | typeof prisma, projectId: string): Promise<TeamRef[]> =>
  (await db.projectExtraTeam.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' }, select: { teamId: true, team: { select: { name: true } } } })).map((r) => ({
    id: r.teamId,
    name: r.team.name,
  }));

/** The team names as the header shows them, main first: "Code Crafters + Team Astra". */
export const teamsLabel = (teams: TeamRef[]): string => teams.map((t) => t.name).join(' + ');

/** ADR 0142: a main team is never also an extra team of the same project. Run after any main-team change. */
export const dropMainFromExtras = (tx: Tx, projectId: string, mainTeamId: string) => tx.projectExtraTeam.deleteMany({ where: { projectId, teamId: mainTeamId } });

export type ExtraChange = {
  projectId: string;
  add: TeamRef[];
  remove: TeamRef[];
  actorId: string;
  side: Side | null;
  now: Date;
};

/**
 * Adds and removes extra teams of one project, in the caller's transaction. An added team's Leader hears about the
 * project as a newly assigned team does today. A removed team's people (unless they are also in the main team or another
 * team that stays) lose their assignee and helper rows, any order they were the assignee of, and the project's group
 * chat. Their messages and the history stay. `publish()` after the commit sends the notices and list updates.
 */
export const changeExtraTeams = async (tx: Tx, tree: OrgTree, c: ExtraChange): Promise<{ publish: () => Promise<void> }> => {
  const p = await tx.project.findUniqueOrThrow({ where: { id: c.projectId }, select: { ...noticeProjectSelect, salesPersonId: true, conversation: { select: { id: true } } } });
  const before = await extraTeamsOf(tx, c.projectId);
  const add = c.add.filter((t) => t.id !== p.teamId && !before.some((b) => b.id === t.id));
  const remove = c.remove.filter((t) => before.some((b) => b.id === t.id));
  if (!add.length && !remove.length) return { publish: async () => undefined };

  if (add.length) await tx.projectExtraTeam.createMany({ data: add.map((t) => ({ projectId: c.projectId, teamId: t.id, addedById: c.actorId, createdAt: c.now })), skipDuplicates: true });

  let dropped: string[] = [];
  if (remove.length) {
    const removeIds = remove.map((t) => t.id);
    await tx.projectExtraTeam.deleteMany({ where: { projectId: c.projectId, teamId: { in: removeIds } } });
    const keep = [...(p.teamId ? [p.teamId] : []), ...before.filter((b) => !removeIds.includes(b.id)).map((b) => b.id), ...add.map((t) => t.id)];
    const [gone, staying] = await Promise.all([
      tx.membership.findMany({ where: { unitId: { in: removeIds } }, select: { userId: true } }),
      keep.length ? tx.membership.findMany({ where: { unitId: { in: keep } }, select: { userId: true } }) : Promise.resolve([]),
    ]);
    const stays = new Set(staying.map((m) => m.userId));
    dropped = [...new Set(gone.map((m) => m.userId))].filter((id) => !stays.has(id));
    if (dropped.length) {
      await tx.projectAssignee.deleteMany({ where: { projectId: c.projectId, userId: { in: dropped } } });
      await tx.projectHelper.deleteMany({ where: { projectId: c.projectId, userId: { in: dropped } } });
      // ADR 0155: the dropped people leave every order they are a member of; members from the teams that stay keep it.
      const orders = await tx.order.findMany({ where: { projectId: c.projectId, assignees: { some: { userId: { in: dropped } } } }, select: { id: true, assigneeId: true } });
      for (const o of orders) {
        const from = await assigneeIdsOf(tx, o.id);
        await tx.orderAssignee.deleteMany({ where: { orderId: o.id, userId: { in: dropped } } });
        await syncPrimaryAssignee(tx, o.id);
        const to = from.filter((id) => !dropped.includes(id));
        await writeAudit(tx, {
          entity: 'ORDER',
          entityId: o.id,
          action: 'UPDATE',
          actorId: c.actorId,
          changes: { assigneeId: { from: o.assigneeId, to: to[0] ?? null }, assigneeIds: { from, to } },
          meta: { projectId: c.projectId, reason: 'team removed from the project' },
        });
      }
      const groupIds = dropped.filter((id) => id !== p.salesPersonId);
      if (p.conversation && groupIds.length) {
        await tx.conversationMember.updateMany({ where: { conversationId: p.conversation.id, userId: { in: groupIds }, leftAt: null }, data: { leftAt: c.now } });
      }
    }
  }

  const after = await extraTeamsOf(tx, c.projectId);
  const main = p.team && p.teamId ? [{ id: p.teamId, name: p.team.name }] : [];
  const fromLabel = teamsLabel([...main, ...before]);
  const toLabel = teamsLabel([...main, ...after]);
  const meta = { projectId: c.projectId, reason: 'teams changed in the portal', added: add.map((t) => t.name), removed: remove.map((t) => t.name) };
  await writeAudit(tx, { entity: 'PROJECT', entityId: c.projectId, action: 'UPDATE', actorId: c.actorId, changes: { extraTeamIds: { from: before.map((t) => t.id), to: after.map((t) => t.id) } }, meta });
  await logEvent(
    tx,
    {
      projectId: c.projectId,
      type: 'TEAM_CHANGED',
      actorId: c.actorId,
      side: c.side,
      meta: { fromTeamId: p.teamId, toTeamId: p.teamId, fromTeamName: fromLabel, toTeamName: toLabel, addedTeams: add, removedTeams: remove },
    },
    c.now,
  );
  await tx.project.update({ where: { id: c.projectId }, data: { workActivityAt: c.now } });

  // Each added team hears as a newly assigned team does: its Leader (or the backup standing in) and its Managers.
  const notices: { publish: () => Promise<void> }[] = [];
  for (const t of add) {
    notices.push(
      await workNotice(
        tx,
        tree,
        { ...p, teamId: t.id, team: { name: t.name }, extraTeamIds: [] },
        { type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED, to: ['OPERATION'], fromSide: null, actorId: c.actorId, popup: true, extra: { toTeamId: t.id, message: `New project assigned: ${p.name}` } },
        c.now,
      ),
    );
  }
  const touched = [...(p.teamId ? [p.teamId] : []), ...after.map((t) => t.id), ...remove.map((t) => t.id)];
  return {
    publish: async () => {
      for (const n of notices) await n.publish();
      await syncProjectGroupSafely(c.projectId);
      const members = await prisma.membership.findMany({ where: { unitId: { in: touched } }, select: { userId: true, unitId: true } });
      for (const t of touched) await queueFanout({ userIds: members.filter((m) => m.unitId === t).map((m) => m.userId), event: { type: 'projects_changed', teamId: t } });
    },
  };
};
