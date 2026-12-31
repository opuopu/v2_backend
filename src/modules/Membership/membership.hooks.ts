import type { Prisma } from '../../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';
import { teamOrderWhere } from '../Work/work.orderTeam';
import { dhakaDay, ownersOf, ownerSelect } from '../Ticket/ticket.owner';
import { memberUsesChats } from '../DirectClient/dc.access';

export type MemberMoved = { userId: string; fromUnitId: string; toUnitId: string; actorId: string };

/**
 * Called inside the move transaction. ADR 0097 §9: leaving the old team works like being removed from it: the open
 * orders of that team go back to its New / Unassigned list, and the threads kept from that team end. Throwing rolls
 * the move back.
 */
export const onMemberMoved = async (tx: Prisma.TransactionClient, moved: MemberMoved): Promise<void> =>
  onMemberRemoved(tx, { userId: moved.userId, unitId: moved.fromUnitId, actorId: moved.actorId });

export type MemberRemoved = { userId: string; unitId: string; actorId: string };

/**
 * ADR 0077: called inside the remove transaction. The person's open orders of that team go back to the team's
 * New / Unassigned list, so the Lead assigns them again. Delivered and done orders keep their assignee.
 */
export const onMemberRemoved = async (tx: Prisma.TransactionClient, removed: MemberRemoved): Promise<void> => {
  // ADR 0097 §10: threads the person kept because of this team (after a team change, ADR 0096) end with the team.
  await tx.projectFollower.deleteMany({ where: { userId: removed.userId, fromTeamId: removed.unitId } });
  await unassignOpenOrders(tx, removed.userId, teamOrderWhere([removed.unitId]), removed.actorId, 'assignee removed from the team');
};

/**
 * ADR 0077: the person's open orders (not Delivered or Done) matching `where` lose their assignee, so the Lead
 * assigns them again. Delivered and done orders keep their assignee.
 */
export const unassignOpenOrders = async (
  tx: Prisma.TransactionClient,
  userId: string,
  where: Prisma.OrderWhereInput,
  actorId: string,
  reason: string,
): Promise<void> => {
  const open = await tx.order.findMany({
    where: { AND: [{ assigneeId: userId, opsStage: { notIn: ['DELIVERED', 'DONE'] } }, where] },
    select: { id: true, projectId: true },
  });
  if (open.length === 0) return;
  await tx.order.updateMany({ where: { id: { in: open.map((o) => o.id) } }, data: { assigneeId: null, assignedAt: null } });
  for (const o of open) {
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'UPDATE',
      actorId,
      changes: { assigneeId: { from: userId, to: null } },
      meta: { projectId: o.projectId, reason },
    });
  }
};

/**
 * Head change: the open tickets a team's Lead holds as Lead (`OPS_LEAD` owner of this team), read before the old Head
 * is moved down. Owners are worked out live (ticket.owner.ts), so these move to the new Head with no row update; the
 * list only feeds the audit line of the move.
 */
export const leadTicketsHeldBy = async (tx: Prisma.TransactionClient, teamId: string, userId: string): Promise<{ id: string; projectId: string }[]> => {
  const rows = await tx.ticket.findMany({
    where: {
      status: 'OPEN',
      ownerSide: 'OPERATION',
      OR: [{ project: { teamId } }, { order: { deliveredByTeamId: teamId } }, { project: { extraTeams: { some: { teamId } } } }],
    },
    select: { ...ownerSelect, projectId: true },
  });
  if (rows.length === 0) return [];
  const owners = await ownersOf(tx, rows);
  return rows
    .filter((t) => {
      const o = owners.get(t.id);
      return !!o && o.via === 'OPS_LEAD' && o.teamId === teamId && o.userIds.includes(userId);
    })
    .map((t) => ({ id: t.id, projectId: t.projectId }));
};

export type HeadChanged = {
  teamId: string;
  oldHeadId: string;
  newHeadId: string;
  actorId: string;
  /** From `leadTicketsHeldBy`, read before the old Head was moved down. */
  heldTickets: { id: string; projectId: string }[];
  now?: Date;
};

/**
 * Called inside the makeRoomForLeader transaction when a team's Head is replaced (the old Head is already a plain
 * member, the new Head's row may not exist yet). Past audit lines and history are left as they are.
 *   - Open tickets the old Head held as this team's Lead now belong to the new Head: one audit line each.
 *   - Backup rows of this team for the old Head that still count (today or later) point to the new Head; a row whose
 *     backup is the new Head has nobody left to cover and is removed.
 *   - Direct Clients chats of this team: the new Head joins as Team leader; the old Head, still in the team, stays as
 *     a plain team member instead of leaving at the next resync. Returns what to publish after the commit.
 */
export const onHeadChanged = async (tx: Prisma.TransactionClient, c: HeadChanged): Promise<{ dcClientIds: string[] }> => {
  if (c.oldHeadId === c.newHeadId) return { dcClientIds: [] };
  const now = c.now ?? new Date();
  for (const t of c.heldTickets) {
    await writeAudit(tx, {
      entity: 'TICKET',
      entityId: t.id,
      action: 'UPDATE',
      actorId: c.actorId,
      changes: { owner: { from: c.oldHeadId, to: c.newHeadId } },
      meta: { projectId: t.projectId, teamId: c.teamId, reason: 'HEAD_CHANGED' },
    });
  }

  const backups = await tx.leadBackup.findMany({
    where: { teamId: c.teamId, leadId: c.oldHeadId, awayTo: { gte: dhakaDay(now) } },
    select: { id: true, backupUserId: true, awayFrom: true, awayTo: true },
  });
  for (const b of backups) {
    const days = { awayFrom: b.awayFrom.toISOString().slice(0, 10), awayTo: b.awayTo.toISOString().slice(0, 10) };
    if (b.backupUserId === c.newHeadId) {
      await tx.leadBackup.delete({ where: { id: b.id } });
      await writeAudit(tx, {
        entity: 'LEAD_BACKUP',
        entityId: b.id,
        action: 'DELETE',
        actorId: c.actorId,
        changes: { teamId: c.teamId, leadId: c.oldHeadId, backupUserId: b.backupUserId, ...days },
        meta: { reason: 'BACKUP_IS_NEW_HEAD' },
      });
    } else {
      await tx.leadBackup.update({ where: { id: b.id }, data: { leadId: c.newHeadId } });
      await writeAudit(tx, {
        entity: 'LEAD_BACKUP',
        entityId: b.id,
        action: 'UPDATE',
        actorId: c.actorId,
        changes: { leadId: { from: c.oldHeadId, to: c.newHeadId } },
        meta: { teamId: c.teamId, reason: 'HEAD_CHANGED', ...days },
      });
    }
  }

  return { dcClientIds: await moveDcTeamLeader(tx, c, now) };
};

/** ADR 0140 §6 / 0144: the Team leader rows of this team's client chats follow the Head. */
const moveDcTeamLeader = async (tx: Prisma.TransactionClient, c: HeadChanged, now: Date): Promise<string[]> => {
  const clients = await tx.directClient.findMany({
    where: { status: { not: 'ARCHIVED' }, OR: [{ teamId: c.teamId }, { teamLinks: { some: { teamId: c.teamId } } }] },
    select: { id: true, teamId: true, teamLinks: { select: { teamId: true } } },
  });
  if (clients.length === 0) return [];
  const newHead = await tx.user.findFirst({
    where: { id: c.newHeadId, accountStatus: 'ACTIVE', deletedAt: null },
    select: { systemRole: true, dcAccess: { select: { useChats: true, manageClients: true, automation: true } } },
  });
  const newHeadChats = !!newHead && memberUsesChats(newHead, newHead.dcAccess);
  const oldHeadOf = new Set(
    (await tx.membership.findMany({ where: { userId: c.oldHeadId, position: 'HEAD', NOT: { unitId: c.teamId } }, select: { unitId: true } })).map((m) => m.unitId),
  );
  const oldInTeam = !!(await tx.membership.findUnique({ where: { userId_unitId: { userId: c.oldHeadId, unitId: c.teamId } }, select: { id: true } }));
  const touched: string[] = [];
  for (const cl of clients) {
    const opsTeams = new Set([cl.teamId, ...cl.teamLinks.map((l) => l.teamId)].filter((t): t is string => !!t));
    const rows = await tx.dcMember.findMany({
      where: { clientId: cl.id, userId: { in: [c.oldHeadId, c.newHeadId] }, leftAt: null },
      select: { userId: true, source: true, reason: true },
    });
    const oldRow = rows.find((r) => r.userId === c.oldHeadId);
    const newRow = rows.find((r) => r.userId === c.newHeadId);
    const changes: Record<string, unknown> = {};
    // The old Head leads another of this client's teams: the Team leader row still holds.
    const oldStillLeads = [...opsTeams].some((t) => oldHeadOf.has(t));
    if (oldRow && oldRow.source === 'AUTO' && oldRow.reason === 'TEAM_LEADER' && !oldStillLeads && oldInTeam) {
      await tx.dcMember.update({
        where: { clientId_userId: { clientId: cl.id, userId: c.oldHeadId } },
        data: { source: 'MANUAL', reason: 'TEAM_MEMBER', side: 'OPERATION' },
      });
      changes.member = [c.oldHeadId];
    }
    // A higher automatic reason (Ops Manager of this client) already holds the new Head: one row, left as it is.
    if (newHeadChats && (!newRow || newRow.source === 'MANUAL')) {
      const data = { side: 'OPERATION' as const, source: 'AUTO' as const, reason: 'TEAM_LEADER' as const, addedById: null, leftAt: null };
      await tx.dcMember.upsert({
        where: { clientId_userId: { clientId: cl.id, userId: c.newHeadId } },
        create: { clientId: cl.id, userId: c.newHeadId, ...data, joinedAt: now },
        update: newRow ? data : { ...data, joinedAt: now, unreadCount: 0 },
      });
      changes.added = [c.newHeadId];
    }
    if (Object.keys(changes).length) {
      await tx.dcAuditLog.create({ data: { clientId: cl.id, actorId: c.actorId, action: 'PEOPLE_CHANGED', changes: { ...changes, by: 'head change' } as Prisma.InputJsonValue } });
      touched.push(cl.id);
    }
  }
  return touched;
};
