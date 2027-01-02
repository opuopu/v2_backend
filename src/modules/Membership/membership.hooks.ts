import type { Prisma } from '../../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';
import { teamOrderWhere } from '../Work/work.orderTeam';
import { assignedToWhere, removeAssigneeFrom } from '../Work/work.assignees';
import { dhakaDay, ownersOf, ownerSelect } from '../Ticket/ticket.owner';
import { memberUsesChats } from '../DirectClient/dc.access';
import { dropContactGrants } from '../DirectClient/dc.contact-access';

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
 * New / Unassigned list when they were its only member, so the Lead assigns them again (ADR 0155: other members
 * stay). Delivered and done orders keep their members.
 */
export const onMemberRemoved = async (tx: Prisma.TransactionClient, removed: MemberRemoved): Promise<void> => {
  // ADR 0097 §10: threads the person kept because of this team (after a team change, ADR 0096) end with the team.
  await tx.projectFollower.deleteMany({ where: { userId: removed.userId, fromTeamId: removed.unitId } });
  await unassignOpenOrders(tx, removed.userId, teamOrderWhere([removed.unitId]), removed.actorId, 'assignee removed from the team');
};

/**
 * ADR 0077: the person's open orders (not Delivered or Done) matching `where` lose them as a member, so the Lead
 * assigns them again. Delivered and done orders keep their members. ADR 0155: the other members of those orders stay.
 */
export const unassignOpenOrders = async (
  tx: Prisma.TransactionClient,
  userId: string,
  where: Prisma.OrderWhereInput,
  actorId: string,
  reason: string,
): Promise<void> => {
  const open = await tx.order.findMany({
    where: { AND: [{ OR: [assignedToWhere(userId), { assigneeId: userId }], opsStage: { notIn: ['DELIVERED', 'DONE'] } }, where] },
    select: { id: true, projectId: true, assigneeId: true },
  });
  if (open.length === 0) return;
  await removeAssigneeFrom(
    tx,
    open.map((o) => o.id),
    userId,
  );
  const after = new Map((await tx.order.findMany({ where: { id: { in: open.map((o) => o.id) } }, select: { id: true, assigneeId: true } })).map((o) => [o.id, o.assigneeId]));
  for (const o of open) {
    const to = after.get(o.id) ?? null;
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'UPDATE',
      actorId,
      changes: { assignees: { removed: [userId] }, ...(o.assigneeId !== to ? { assigneeId: { from: o.assigneeId, to } } : {}) },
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
 *   - The old Head's backup rows of this team end (endOldHeadBackups): the new Head sets his own away dates.
 *   - Direct Clients chats of this team: the new Head joins as Team leader; the old Head, still in the team, stays as
 *     a plain team member instead of leaving at the next resync; an old Head who left the team leaves the chat now.
 *     Returns what to publish after the commit.
 */
export type HeadChangeResult = { dcClientIds: string[]; dcRemoved: { clientId: string; userIds: string[] }[] };

export const onHeadChanged = async (tx: Prisma.TransactionClient, c: HeadChanged): Promise<HeadChangeResult> => {
  if (c.oldHeadId === c.newHeadId) return { dcClientIds: [], dcRemoved: [] };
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

  await endOldHeadBackups(tx, c, now);
  return moveDcTeamLeader(tx, c, now);
};

/**
 * ADR 0146 §3: the old Head's away dates for this team end with the Head post (`awayBackupsOf` reads rows by team, not
 * by Lead, so a kept row would hand the new Head's work to the backup). A row starting today or later is removed; a row
 * that started before today and still runs ends yesterday (Asia/Dhaka). Past rows are history and stay.
 */
const endOldHeadBackups = async (tx: Prisma.TransactionClient, c: HeadChanged, now: Date): Promise<void> => {
  const today = dhakaDay(now);
  const yesterday = new Date(today.getTime() - 86400000);
  const backups = await tx.leadBackup.findMany({
    where: { teamId: c.teamId, leadId: c.oldHeadId, awayTo: { gte: today } },
    select: { id: true, backupUserId: true, awayFrom: true, awayTo: true },
  });
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  for (const b of backups) {
    const days = { awayFrom: ymd(b.awayFrom), awayTo: ymd(b.awayTo) };
    if (b.awayFrom.getTime() >= today.getTime()) {
      await tx.leadBackup.delete({ where: { id: b.id } });
      await writeAudit(tx, {
        entity: 'LEAD_BACKUP',
        entityId: b.id,
        action: 'DELETE',
        actorId: c.actorId,
        changes: { teamId: c.teamId, leadId: c.oldHeadId, backupUserId: b.backupUserId, ...days },
        meta: { reason: 'HEAD_CHANGED' },
      });
    } else {
      await tx.leadBackup.update({ where: { id: b.id }, data: { awayTo: yesterday } });
      await writeAudit(tx, {
        entity: 'LEAD_BACKUP',
        entityId: b.id,
        action: 'UPDATE',
        actorId: c.actorId,
        changes: { awayTo: { from: days.awayTo, to: ymd(yesterday) } },
        meta: { teamId: c.teamId, leadId: c.oldHeadId, reason: 'HEAD_CHANGED' },
      });
    }
  }
};

/** ADR 0140 §6 / 0144: the Team leader rows of this team's client chats follow the Head. */
const moveDcTeamLeader = async (tx: Prisma.TransactionClient, c: HeadChanged, now: Date): Promise<HeadChangeResult> => {
  const clients = await tx.directClient.findMany({
    where: { status: { not: 'ARCHIVED' }, OR: [{ teamId: c.teamId }, { teamLinks: { some: { teamId: c.teamId } } }] },
    select: { id: true, teamId: true, teamLinks: { select: { teamId: true } }, opsManagerId: true, opsManagerLinks: { select: { userId: true } } },
  });
  const dcRemoved: HeadChangeResult['dcRemoved'] = [];
  if (clients.length === 0) return { dcClientIds: [], dcRemoved };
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
    const oldManagesClient = cl.opsManagerId === c.oldHeadId || cl.opsManagerLinks.some((l) => l.userId === c.oldHeadId);
    const oldKey = { clientId_userId: { clientId: cl.id, userId: c.oldHeadId } };
    if (oldRow && oldRow.source === 'AUTO' && oldRow.reason === 'TEAM_LEADER' && !oldStillLeads) {
      if (oldInTeam) {
        await tx.dcMember.update({ where: oldKey, data: { source: 'MANUAL', reason: 'TEAM_MEMBER', side: 'OPERATION' } });
        changes.member = [c.oldHeadId];
      } else if (oldManagesClient) {
        // A dual Manager who is this client's Ops Manager stays in the chat for that reason.
        await tx.dcMember.update({ where: oldKey, data: { reason: 'OPS_MANAGER' } });
        changes.manager = [c.oldHeadId];
      } else {
        // ADR 0146: a Manager replaced as Head left the team (makeRoomForLeader); he leaves the chat now, not at the resync.
        await tx.dcMember.update({ where: oldKey, data: { leftAt: now, unreadCount: 0 } });
        await dropContactGrants(tx, { clientIds: [cl.id], userIds: [c.oldHeadId] }, c.actorId, 'left the team');
        changes.removed = [c.oldHeadId];
        dcRemoved.push({ clientId: cl.id, userIds: [c.oldHeadId] });
      }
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
  return { dcClientIds: touched, dcRemoved };
};
