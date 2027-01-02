import type { Prisma } from '../../../generated/prisma/client';
import { onOrderTeamGiven } from '../Sync/kam.teamOwner';
import type { OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { queueFanout } from '../Notification/notification.fanout';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { projectName } from '../Sync/project.name';
import type { Side } from './work.access';
import { logEvent } from './work.actions';
import { assigneeIdsOf, clearAssignees, removeAssigneeFrom } from './work.assignees';
import { noTeamManagers, projectNotice } from './work.notify';
import { dropMainFromExtras } from './work.extraTeams';
import { recomputeCurrentOrder } from './work.orderSync';
import { isClosedStatus } from './work.orders';

// ADR 0106: one client + profile + team is one thread (a project). Two teams never share one.
//
// Giving a team, changing it, and a team that Sync from KAM finds in the sheet all end here:
//   - the team already has a thread with this client and profile: the order joins it;
//   - else the order is the only one in its thread, or the only running one of a thread that had no team: the thread
//     itself goes to the team;
//   - else the order leaves for a new thread, with its own messages, files, issues, meetings and tickets.
// Every caller holds the KAM lock.

type Tx = Prisma.TransactionClient;

/** The team's thread with this client and profile, the oldest first. */
export const teamThread = (tx: Tx, projectKey: string, teamId: string, exceptId?: string) =>
  projectKey
    ? tx.project.findFirst({ where: { projectKey, teamId, ...(exceptId ? { id: { not: exceptId } } : {}) }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    : Promise.resolve(null);

/** The current order, and the project's status and Order Number after its orders changed. */
const refreshThread = async (tx: Tx, projectId: string) => {
  await recomputeCurrentOrder(tx, projectId);
  const p = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { origin: true, status: true, orderNumber: true, currentOrder: { select: { kamStatus: true, deadlineAt: true } }, orders: { select: { orderNumber: true } } },
  });
  if (!p.currentOrder) return;
  const data: Prisma.ProjectUncheckedUpdateInput = { deadlineAt: p.currentOrder.deadlineAt };
  if (p.origin === 'KAM' && p.status !== 'MAINTENANCE') data.status = p.currentOrder.kamStatus;
  if (!p.orderNumber) {
    const free = p.orders.map((o) => o.orderNumber).find((n) => !!n);
    if (free && !(await tx.project.findFirst({ where: { orderNumber: free }, select: { id: true } }))) data.orderNumber = free;
  }
  await tx.project.update({ where: { id: projectId }, data });
};

/** The turn of a thread that is joined or split goes along, unless the other thread has an open one. */
const moveTurn = async (tx: Tx, fromId: string, toId: string) => {
  const from = await tx.threadTurn.findUnique({ where: { projectId: fromId } });
  if (!from) return;
  const to = await tx.threadTurn.findUnique({ where: { projectId: toId }, select: { side: true } });
  if (to && (to.side || !from.side)) return void (await tx.threadTurn.delete({ where: { projectId: fromId } }));
  if (to) await tx.threadTurn.delete({ where: { projectId: toId } });
  await tx.threadTurn.update({ where: { projectId: fromId }, data: { projectId: toId } });
};

/**
 * ADR 0130: the issues of a thread follow its team and service line, so their notifications and filters reach the
 * team that has the work now. Issues raised without a project (ADR 0128) keep their own team.
 */
export const issuesFollowThread = async (tx: Tx, projectId: string) => {
  const p = await tx.project.findUnique({ where: { id: projectId }, select: { teamId: true, serviceLineId: true } });
  if (!p) return;
  await tx.issueEntry.updateMany({
    where: { projectId, offPortal: false },
    data: { teamId: p.teamId, ...(p.serviceLineId ? { serviceLineId: p.serviceLineId } : {}) },
  });
};

/** The whole thread `fromId` joins `toId` and is gone. */
const joinThread = async (tx: Tx, fromId: string, toId: string) => {
  const where = { projectId: fromId };
  const data = { projectId: toId };
  const both = await tx.order.findMany({ where: { projectId: { in: [fromId, toId] } }, select: { orderKey: true } });
  if (new Set(both.map((o) => o.orderKey)).size !== both.length) throw new AppError(409, 'This order is already in the thread of that team.');
  const from = await tx.project.findUniqueOrThrow({ where: { id: fromId }, select: { workOpen: true } });
  await tx.project.update({ where: { id: fromId }, data: { currentOrderId: null } });
  await tx.order.updateMany({ where, data });
  await tx.workItem.updateMany({ where, data });
  await tx.workEvent.updateMany({ where, data });
  await tx.updateMeeting.updateMany({ where, data });
  await tx.ticket.updateMany({ where, data });
  await tx.issueEntry.updateMany({ where, data });
  await issuesFollowThread(tx, toId);
  await tx.updateRequest.updateMany({ where, data });
  await tx.aiQuestion.updateMany({ where, data });
  await tx.aiCall.updateMany({ where, data });
  await tx.aiResult.updateMany({ where, data });
  await moveTurn(tx, fromId, toId);
  await tx.$executeRaw`update "notifications" set "projectId" = ${toId}::uuid, "payload" = jsonb_set("payload", '{projectId}', to_jsonb(${toId}::text)) where "projectId" = ${fromId}::uuid`;
  // The old project chat (ADR 0052), when there is one.
  const chat = await tx.conversation.findUnique({ where: { projectId: fromId }, select: { id: true } });
  if (chat) {
    const other = await tx.conversation.findUnique({ where: { projectId: toId }, select: { id: true } });
    if (!other) await tx.conversation.update({ where: { id: chat.id }, data });
    else {
      await tx.message.updateMany({ where: { conversationId: chat.id }, data: { conversationId: other.id } });
      await tx.messagePin.updateMany({ where: { conversationId: chat.id }, data: { conversationId: other.id } });
      await tx.conversation.delete({ where: { id: chat.id } });
    }
  }
  await tx.project.delete({ where: { id: fromId } });
  if (from.workOpen) await tx.project.update({ where: { id: toId }, data: { workOpen: true } });
};

/** One order, with everything written about it, goes from one thread to another. */
const moveOrder = async (tx: Tx, order: { id: string; orderKey: string; orderNumber: string | null }, fromId: string, toId: string) => {
  if (await tx.order.findUnique({ where: { projectId_orderKey: { projectId: toId, orderKey: order.orderKey } }, select: { id: true } })) throw new AppError(409, 'This order is already in the thread of that team.');
  const where = { projectId: fromId, orderId: order.id };
  const data = { projectId: toId };
  const items = (await tx.workItem.findMany({ where, select: { id: true } })).map((i) => i.id);
  await tx.project.updateMany({ where: { id: fromId, currentOrderId: order.id }, data: { currentOrderId: null } });
  await tx.order.update({ where: { id: order.id }, data });
  await tx.workItem.updateMany({ where, data });
  await tx.workEvent.updateMany({ where, data });
  await tx.updateMeeting.updateMany({ where, data });
  await tx.ticket.updateMany({ where, data });
  if (order.orderNumber) await tx.issueEntry.updateMany({ where: { projectId: fromId, orderNumber: order.orderNumber }, data });
  await issuesFollowThread(tx, toId);
  const turn = await tx.threadTurn.findUnique({ where: { projectId: fromId }, select: { latestItemId: true, holdOrderId: true } });
  if (turn && ((turn.latestItemId && items.includes(turn.latestItemId)) || turn.holdOrderId === order.id)) await moveTurn(tx, fromId, toId);
  await tx.$executeRaw`update "notifications" set "projectId" = ${toId}::uuid, "payload" = jsonb_set("payload", '{projectId}', to_jsonb(${toId}::text))
    where "projectId" = ${fromId}::uuid and ("payload"->>'orderId' = ${order.id} or "payload"->>'itemId' = any(${items}::text[]))`;
};

/** A new, empty thread of the same client and profile for one order. */
const openThreadFor = async (tx: Tx, fromId: string, orderId: string, team: { id: string; name: string; serviceLineId: string }, now: Date): Promise<string> => {
  const p = await tx.project.findUniqueOrThrow({ where: { id: fromId }, include: { profile: { select: { name: true } } } });
  const o = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  const ownNumber = !!o.orderNumber && p.orderNumber === o.orderNumber;
  if (ownNumber) await tx.project.update({ where: { id: fromId }, data: { orderNumber: null } });
  const created = await tx.project.create({
    data: {
      projectKey: p.projectKey,
      name: projectName(p.clientUserId, p.profile?.name ?? p.profileName, o.valueCents),
      totalValueCents: o.valueCents,
      sourceId: p.sourceId,
      origin: p.origin,
      createdById: p.createdById,
      sheetRow: o.sheetRow,
      rowHash: p.rowHash,
      salesPersonId: p.salesPersonId,
      salesEmployeeId: p.salesEmployeeId,
      salesTeamText: p.salesTeamText,
      orderDate: o.startDate,
      profileName: p.profileName,
      profileId: p.profileId,
      clientUserId: p.clientUserId,
      orderLink: p.orderLink,
      instructionUrl: o.instructionUrl,
      category: p.category,
      deliveredBy: team.name,
      teamId: team.id,
      serviceLineId: team.serviceLineId,
      status: o.kamStatus,
      valueCents: o.valueCents,
      deadlineAt: o.deadlineAt,
      lastSyncedAt: p.lastSyncedAt,
      workActivityAt: now,
      workOpen: p.workOpen,
      ...(ownNumber ? { orderNumber: o.orderNumber } : {}),
    },
    select: { id: true },
  });
  // What a person had read stays read.
  const reads = await tx.workProjectRead.findMany({ where: { projectId: fromId } });
  if (reads.length) await tx.workProjectRead.createMany({ data: reads.map((r) => ({ ...r, projectId: created.id })), skipDuplicates: true });
  return created.id;
};

export type MoveInput = {
  projectId: string;
  /** The order the team is for; null for a project without orders. */
  orderId: string | null;
  team: { id: string; name: string; serviceLineId: string };
  actorId: string | null;
  side: Side | null;
  /** SHEET: Delivered By, found by a person's Sync from KAM. */
  how: 'PORTAL' | 'SHEET';
  now: Date;
};
export type Moved = { projectId: string; publish: () => Promise<void> };

/** Gives the order (or the project without orders) to the team, in the one thread that team has with the client. */
export const moveToTeam = async (tx: Tx, tree: OrgTree, input: MoveInput): Promise<Moved> => {
  const { projectId, team, actorId, now } = input;
  const p = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { projectKey: true, teamId: true, category: true, serviceLineId: true, team: { select: { name: true } }, orders: { select: { id: true, orderKey: true, orderNumber: true, assigneeId: true, deliveredByTeamId: true, deliveredBy: true, kamStatus: true } } } });
  const order = input.orderId ? p.orders.find((o) => o.id === input.orderId) : undefined;
  if (input.orderId && !order) throw new AppError(409, 'Someone else just changed this. Refresh the project.');
  // 2026-12-30: the order needed a team, so the Managers of its service line (or the Super Admin) list it under "Needs a
  // team"; they get the same projects_changed event as the team's people, so the row leaves their table at once.
  const neededTeam = !!order && !order.deliveredByTeamId && (!!order.deliveredBy || !p.teamId);
  const watchers = neededTeam ? await noTeamManagers(tx, tree, { id: projectId, name: '', orderNumber: null, clientUserId: '', teamId: null, category: p.category, serviceLineId: p.serviceLineId }) : [];
  const alone = !order || !p.orders.some((o) => o.id !== order.id && (p.teamId || !isClosedStatus(o.kamStatus)));
  const stays = p.teamId === team.id;
  const meta = { projectId, reason: input.how === 'SHEET' ? 'team read from the KAM sheet' : 'team changed in the portal' };

  let to = projectId;
  if (!stays) {
    const there = await teamThread(tx, p.projectKey, team.id, projectId);
    if (alone) {
      // The old team's people lose the thread at once: nothing of them stays on it.
      await tx.projectAssignee.deleteMany({ where: { projectId } });
      await tx.projectHelper.deleteMany({ where: { projectId } });
      await tx.projectFollower.deleteMany({ where: { projectId } });
      if (there) {
        await joinThread(tx, projectId, there.id);
        to = there.id;
      } else {
        await tx.project.update({ where: { id: projectId }, data: { teamId: team.id, serviceLineId: team.serviceLineId, deliveredBy: team.name } });
        await issuesFollowThread(tx, projectId);
      }
    } else {
      to = there?.id ?? (await openThreadFor(tx, projectId, order!.id, team, now));
      await moveOrder(tx, order!, projectId, to);
    }
  }
  if (order) {
    // The old team's members leave; ADR 0155: a member who is also in the new team stays. With none left, the order
    // waits for the new Leader to give it out.
    const members = await assigneeIdsOf(tx, order.id);
    const inNew = new Set((await tx.membership.findMany({ where: { unitId: team.id, userId: { in: members } }, select: { userId: true } })).map((m) => m.userId));
    const staying = members.filter((id) => inNew.has(id));
    await tx.order.update({ where: { id: order.id }, data: { deliveredByTeamId: team.id, deliveredBy: team.name } });
    // ADR 0158: the new team goes to the KAM row's Delivered By on the next write-back; NRA becomes WIP.
    if (order.deliveredByTeamId !== team.id || p.teamId !== team.id) await onOrderTeamGiven(tx, order.id, now);
    if (staying.length === 0) await clearAssignees(tx, [order.id]);
    else for (const id of members.filter((m) => !inNew.has(m))) await removeAssigneeFrom(tx, [order.id], id);
    const after = await tx.order.findUniqueOrThrow({ where: { id: order.id }, select: { assigneeId: true } });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: order.id,
      action: 'UPDATE',
      actorId,
      changes: { deliveredByTeamId: { from: order.deliveredByTeamId, to: team.id }, assigneeId: { from: order.assigneeId, to: after.assigneeId }, assigneeIds: { from: members, to: staying }, projectId: { from: projectId, to } },
      meta,
    });
  }
  await writeAudit(tx, { entity: 'PROJECT', entityId: to, action: 'UPDATE', actorId, changes: { teamId: { from: p.teamId, to: team.id } }, meta });
  // ADR 0142: the new main team is no longer also an extra team of the thread.
  await dropMainFromExtras(tx, to, team.id);
  if (to !== projectId) {
    await refreshThread(tx, to);
    if (!alone) await refreshThread(tx, projectId);
  }
  if (input.how === 'SHEET') {
    await tx.workEvent.create({ data: { projectId: to, orderId: order?.id ?? null, type: 'TEAM_ASSIGNED', meta: { teamId: team.id, teamName: team.name }, createdAt: now } });
  } else {
    await logEvent(tx, { projectId: to, orderId: order?.id ?? null, type: 'TEAM_CHANGED', actorId: actorId as string, side: input.side, meta: { fromTeamId: p.teamId, toTeamId: team.id, fromTeamName: p.team?.name ?? null, toTeamName: team.name } }, now);
  }
  const moved = await tx.project.update({ where: { id: to }, data: { workActivityAt: now }, select: { name: true } });
  const notice = await projectNotice(tx, tree, to, {
    type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
    to: ['OPERATION'],
    fromSide: null,
    actorId,
    popup: true,
    extra: { fromTeamId: p.teamId, toTeamId: team.id, message: `New project assigned: ${moved.name}`, ...(order ? { orderId: order.id } : {}) },
  }, now);
  return {
    projectId: to,
    publish: async () => {
      await notice.publish();
      await syncProjectGroupSafely(to);
      if (to !== projectId && !alone) await syncProjectGroupSafely(projectId);
      const teams = [team.id, ...(p.teamId && p.teamId !== team.id ? [p.teamId] : [])];
      const members = await prisma.membership.findMany({ where: { unitId: { in: teams } }, select: { userId: true, unitId: true } });
      for (const t of teams) await queueFanout({ userIds: members.filter((m) => m.unitId === t).map((m) => m.userId), event: { type: 'projects_changed', teamId: t } });
      if (watchers.length) await queueFanout({ userIds: watchers, event: { type: 'projects_changed', teamId: team.id } });
    },
  };
};
