import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { ancestorsOf, departmentKindOf, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { queueFanout, REALTIME_EVENT } from '../Notification/notification.fanout';
import { notify } from '../Notification/notification.service';
import { isAwayBackupToday } from '../OpsTeam/opsTeam.service';
import { opsLeadsOf, opsTeamOf } from '../Ticket/ticket.owner';
// Read only inside functions, so the import cycle with work.stage is harmless.
import { BOARD_STAGES } from './work.stage';
import { closeOrderTickets } from '../Ticket/ticket.service';

// T-292 / ADR 0060 §6.3: an Ops Lead gives an order to one person of the order's team, with a priority and an
// internal deadline, and can move it later. Open Operation tickets follow by themselves: their owner is the order's
// assignee, worked out when needed (ticket.owner.ts), so a reassign rewrites no ticket row.
//
// Who may: the Head of the order's Ops team, a Head or Manager of a unit above it (the Operation Manager), or Super
// Admin, and (T-297) the Lead's backup while a lead_backups row covers today (canLeadTeam). Visibility of orders does not change here (T-294).

type Tx = Prisma.TransactionClient;

export const ORDER_NOT_FOUND = 'Order not found';
export const NOT_ALLOWED = "Only the Ops Lead of this order's team can assign it.";
export const NO_TEAM = 'This order has no Ops team yet.';
export const NOT_IN_TEAM = "Pick someone from this order's team.";
/** ADR 0142: the person is in another team of the project, one the caller does not lead. */
export const NOT_YOUR_TEAM = 'Pick someone from a team you lead on this project.';
export const ORDER_CLOSED = 'This order is closed.';
export const CHANGED_MEANWHILE = 'This order was assigned meanwhile. Reload and try again.';
export const alreadyAssigned = (name: string) => `Already assigned to ${name}.`;

const DAY = 24 * 60 * 60 * 1000;
export const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;

/** v4 UI wording 3.6: the internal deadline starts at one day before the KAM deadline. */
export const defaultInternalDeadline = (deadlineAt: Date | null): Date | null => (deadlineAt ? new Date(deadlineAt.getTime() - DAY) : null);

/** Today in Asia/Dhaka (UTC+6, no daylight saving), as the date column stores it. */
export const dhakaToday = (now: Date = new Date()): Date => new Date(`${new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00.000Z`);

/** An active Operation team, or null. */
export const opsTeam = (tree: OrgTree, teamId: string | null): string | null => {
  if (!teamId) return null;
  const u = tree.get(teamId);
  return u && u.type === 'TEAM' && departmentKindOf(tree, teamId) === 'OPERATION' ? teamId : null;
};

/**
 * ADR 0074: the Operation Manager of the team, a Head or Manager of a unit above it (Super Admin is not one). The
 * Manager may take the team's orders themself; only the caller is ever added to the pick list.
 */
export const isManagerAbove = (actor: Actor, tree: OrgTree, teamId: string | null): boolean => {
  if (!isWriter(actor) || !opsTeam(tree, teamId)) return false;
  const above = new Set(ancestorsOf(tree, teamId!).filter((u) => u.id !== teamId).map((u) => u.id));
  return actor.memberships.some((m) => (m.position === 'HEAD' || m.position === 'MANAGER') && above.has(m.unitId));
};

/** The Head of the team, a Head or Manager of a unit above it, or Super Admin. A Viewer never. */
export const canAssignInTeam = (actor: Actor, tree: OrgTree, teamId: string | null): boolean => {
  if (!isWriter(actor) || !opsTeam(tree, teamId)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === teamId) || isManagerAbove(actor, tree, teamId);
};

/**
 * canAssignInTeam, plus the Lead's backup standing in today (T-297: a lead_backups row covers today and the backup is
 * still in the team). Assign, move a card and QC pass all use this.
 */
export const canLeadTeam = async (actor: Actor, tree: OrgTree, teamId: string | null, now: Date = new Date()): Promise<boolean> => {
  if (canAssignInTeam(actor, tree, teamId)) return true;
  if (!teamId || !isWriter(actor) || !opsTeam(tree, teamId)) return false;
  return isAwayBackupToday(actor.id, teamId, now);
};

/**
 * ADR 0060 Q3: the team of a new order. Delivered By wins when it names a team. When it names one the
 * portal does not have, the order has none and waits for a team. Left blank, the profile's default Ops team; otherwise
 * none (the project's team then counts).
 */
export const newOrderTeamId = async (db: Pick<Tx, 'profile'>, profileId: string | null | undefined, deliveredByTeamId: string | null | undefined, deliveredBy: string | null): Promise<string | null> => {
  if (deliveredByTeamId) return deliveredByTeamId;
  if (deliveredBy || !profileId) return null;
  return (await db.profile.findUnique({ where: { id: profileId }, select: { defaultOpsTeamId: true } }))?.defaultOpsTeamId ?? null;
};

const orderSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  deadlineAt: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  opsStage: true,
  kamStatus: true,
  assigneeId: true,
  assignedAt: true,
  priority: true,
  internalDeadlineAt: true,
  assignee: { select: { fullName: true } },
  project: { select: { teamId: true, name: true, clientUserId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const loadOrder = async (db: Tx | typeof prisma, orderId: string): Promise<OrderRow> => {
  const o = await db.order.findUnique({ where: { id: orderId }, select: orderSelect });
  if (!o) throw new AppError(404, ORDER_NOT_FOUND);
  return o;
};

export type TeamRef = { teamId: string; main: boolean };

/**
 * ADR 0142: the project's Operation teams, the main team first, then each extra team in the order it was added. A
 * team that is not an active Operation team is left out, and none is named twice.
 */
export const projectOpsTeams = (tree: OrgTree, mainTeamId: string | null, extraTeamIds: string[]): TeamRef[] => {
  const out: TeamRef[] = [];
  if (opsTeam(tree, mainTeamId)) out.push({ teamId: mainTeamId!, main: true });
  for (const t of extraTeamIds) if (t !== mainTeamId && opsTeam(tree, t) && !out.some((r) => r.teamId === t)) out.push({ teamId: t, main: false });
  return out;
};

/**
 * ADR 0142: the teams of the project this caller may give work to. Super Admin: every team. An Operation Manager: the
 * teams under their own service line(s). A Team Leader (main or extra) or the Leader's backup today: their own team.
 * `may` is the per-team check (canLeadTeam for orders, canAssignInTeam for helpers).
 */
export const usableTeams = async (teams: TeamRef[], may: (teamId: string) => boolean | Promise<boolean>): Promise<TeamRef[]> => {
  const out: TeamRef[] = [];
  for (const t of teams) if (await may(t.teamId)) out.push(t);
  return out;
};

/** The order's teams the caller may use, main first, checked against the caller. Every action runs this on the server. */
const requireAssigner = async (actor: Actor, tree: OrgTree, o: OrderRow, now: Date): Promise<TeamRef[]> => {
  const teamId = opsTeamOf({ order: o, project: o.project });
  if (!isWriter(actor)) throw new AppError(403, NOT_ALLOWED);
  if (!opsTeam(tree, teamId)) {
    if (actor.systemRole === 'SUPER_ADMIN') throw new AppError(409, NO_TEAM);
    throw new AppError(403, NOT_ALLOWED);
  }
  const all = projectOpsTeams(tree, teamId, o.project.extraTeams.map((t) => t.teamId));
  const mine = await usableTeams(all, (t) => canLeadTeam(actor, tree, t, now));
  if (mine.length === 0) throw new AppError(403, NOT_ALLOWED);
  return mine;
};

/** Every team of the order's project (main first), whoever the caller is. */
const orderTeams = (tree: OrgTree, o: OrderRow): TeamRef[] => projectOpsTeams(tree, opsTeamOf({ order: o, project: o.project }), o.project.extraTeams.map((t) => t.teamId));

/** ADR 0142: the first of these extra Operation teams the caller leads (Leader, Manager above, or the Leader's backup today), or null. */
export const extraTeamLedBy = async (actor: Actor, tree: OrgTree, teamIds: string[], now: Date = new Date()): Promise<string | null> => {
  for (const t of teamIds) if (opsTeam(tree, t) && (await canLeadTeam(actor, tree, t, now))) return t;
  return null;
};

type Member = { id: string; fullName: string };

/** The active people of the team (any position), by name. */
export const teamMembers = async (db: Tx | typeof prisma, teamId: string): Promise<Member[]> => {
  const rows = await db.membership.findMany({
    where: { unitId: teamId, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { user: { select: { id: true, fullName: true } } },
  });
  const byId = new Map(rows.map((r) => [r.user.id, r.user]));
  return [...byId.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
};

const orderLabel = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;

export const MANAGER_SELF_LABEL = 'Me (Manager)';

/** ADR 0074: the caller, when they are a Manager above one of these teams and still active; else null. */
const managerSelf = async (db: Tx | typeof prisma, actor: Actor, tree: OrgTree, teamIds: string[]): Promise<Member | null> => {
  if (!teamIds.some((t) => isManagerAbove(actor, tree, t))) return null;
  return db.user.findFirst({ where: { id: actor.id, accountStatus: 'ACTIVE', deletedAt: null }, select: { id: true, fullName: true } });
};

/**
 * "Assign to <last assignee>": the person who had the project's last assigned order, offered when that order's team
 * is one of this project's teams and the person is in a team the caller may pick from (ADR 0142).
 */
export const suggestionFor = async (db: Tx | typeof prisma, o: OrderRow, teamIds: Set<string>, members: Member[]): Promise<{ userId: string; name: string; label: string } | null> => {
  const prev = await db.order.findFirst({
    where: { projectId: o.projectId, id: { not: o.id }, assigneeId: { not: null } },
    orderBy: [{ assignedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    select: { assigneeId: true, deliveredByTeamId: true },
  });
  if (!prev?.assigneeId) return null;
  const prevTeam = prev.deliveredByTeamId ?? o.project.teamId;
  if (!prevTeam || !teamIds.has(prevTeam)) return null;
  const who = members.find((m) => m.id === prev.assigneeId);
  return who ? { userId: who.id, name: who.fullName, label: `Assign to ${who.fullName}` } : null;
};

// ───────────────────────── Assign list ─────────────────────────

/** Members of each team, main first; a person in two of the teams is listed under the first only. */
export const groupedMembers = async (db: Tx | typeof prisma, teams: TeamRef[]): Promise<(TeamRef & { members: Member[] })[]> => {
  const lists = await Promise.all(teams.map((t) => teamMembers(db, t.teamId)));
  const seen = new Set<string>();
  return teams.map((t, i) => ({ ...t, members: lists[i].filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true))) }));
};

export const assignList = async (actor: Actor, tree: OrgTree, orderId: string, now: Date = new Date()) => {
  const o = await loadOrder(prisma, orderId);
  const teams = await requireAssigner(actor, tree, o, now);
  const teamIds = teams.map((t) => t.teamId);
  const [groups, self, names] = await Promise.all([
    groupedMembers(prisma, teams),
    managerSelf(prisma, actor, tree, teamIds),
    prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true } }),
  ]);
  const members = groups.flatMap((g) => g.members);
  const ids = [...new Set([...(self ? [self.id] : []), ...members.map((m) => m.id)])];
  const projectTeamIds = new Set(orderTeams(tree, o).map((t) => t.teamId));
  const [active, off, suggestion] = await Promise.all([
    ids.length ? prisma.order.groupBy({ by: ['assigneeId'], where: { assigneeId: { in: ids }, opsStage: { in: [...BOARD_STAGES] }, AND: [currentTabOrderWhere()] }, _count: { _all: true } }) : Promise.resolve([]),
    ids.length ? prisma.opsOffDay.findMany({ where: { userId: { in: ids }, day: dhakaToday(now) }, select: { userId: true } }) : Promise.resolve([]),
    suggestionFor(prisma, o, projectTeamIds, members),
  ]);
  const countOf = new Map(active.map((a) => [a.assigneeId, a._count._all]));
  const offSet = new Set(off.map((r) => r.userId));
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  const row = (m: Member) => {
    const activeOrders = countOf.get(m.id) ?? 0;
    return { id: m.id, name: m.fullName, activeOrders, offToday: offSet.has(m.id), self: false, line: `${m.fullName} · ${activeOrders} active orders` };
  };
  const selfRow = self
    ? { id: self.id, name: MANAGER_SELF_LABEL, activeOrders: countOf.get(self.id) ?? 0, offToday: offSet.has(self.id), self: true, line: `${MANAGER_SELF_LABEL} · ${countOf.get(self.id) ?? 0} active orders` }
    : null;
  // ADR 0142: one group per team the caller may use, main first; the heading reads "<Team> (main)" for the main team.
  const teamGroups = groups.map((g) => {
    const teamName = nameOf.get(g.teamId) ?? null;
    return { teamId: g.teamId, teamName, main: g.main, heading: g.main ? `${teamName ?? 'Main team'} (main)` : (teamName ?? 'Team'), members: g.members.filter((m) => m.id !== self?.id).map(row) };
  });
  return {
    orderId: o.id,
    orderNumber: orderLabel(o),
    teamId: teams[0].teamId,
    teamName: nameOf.get(teams[0].teamId) ?? null,
    assignee: o.assigneeId ? { id: o.assigneeId, name: o.assignee?.fullName ?? null } : null,
    priority: o.priority,
    internalDeadlineAt: o.internalDeadlineAt,
    defaultInternalDeadlineAt: defaultInternalDeadline(o.deadlineAt),
    suggestion: suggestion && suggestion.userId !== o.assigneeId ? suggestion : null,
    // ADR 0074: a Manager above a team sees themself first as "Me (Manager)". Nobody else is added.
    self: selfRow,
    groups: teamGroups,
    // Every row in one list (self first, then each group), as older screens read it.
    members: [...(selfRow ? [selfRow] : []), ...teamGroups.flatMap((g) => g.members)],
  };
};

// ───────────────────────── Assign and reassign ─────────────────────────

export const assignBodySchema = z
  .object({
    assigneeId: z.string().uuid(),
    priority: z.enum(PRIORITIES).optional(),
    internalDeadlineAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();
export type AssignBody = z.infer<typeof assignBodySchema>;

export const assignOrder = async (actor: Actor, tree: OrgTree, orderId: string, body: AssignBody, now: Date = new Date()) => {
  const before = await loadOrder(prisma, orderId);
  await requireAssigner(actor, tree, before, now);

  const out = await prisma.$transaction(async (tx) => {
    // Checked again inside the transaction, on the row as it is now.
    const o = await loadOrder(tx, orderId);
    const teams = await requireAssigner(actor, tree, o, now);
    // ADR 0136: a delivered order can still get or change its member, so members see what they delivered. Only a cancelled order is closed.
    if (o.kamStatus === 'CANCELLED') throw new AppError(409, ORDER_CLOSED);
    // ADR 0074 §2 / ADR 0142: an active person of a team the caller may use, or the caller when they are a Manager
    // above one. A person of another team of the project: 403. Anyone else: 422.
    const groups = await groupedMembers(tx, teams);
    const hit = groups.find((g) => g.members.some((m) => m.id === body.assigneeId));
    const self = !hit && body.assigneeId === actor.id ? await managerSelf(tx, actor, tree, teams.map((t) => t.teamId)) : null;
    const to = hit?.members.find((m) => m.id === body.assigneeId) ?? self;
    if (!to) {
      const others = orderTeams(tree, o).filter((t) => !teams.some((u) => u.teamId === t.teamId));
      const inOther = others.length ? await tx.membership.findFirst({ where: { userId: body.assigneeId, unitId: { in: others.map((t) => t.teamId) }, user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { id: true } }) : null;
      throw inOther ? new AppError(403, NOT_YOUR_TEAM) : new AppError(422, NOT_IN_TEAM);
    }
    // The team the work goes to: the assignee's team, or for a Manager taking it, the first team they are above.
    const teamId = hit?.teamId ?? teams.find((t) => isManagerAbove(actor, tree, t.teamId))?.teamId ?? teams[0].teamId;
    if (o.assigneeId === to.id) throw new AppError(409, alreadyAssigned(to.fullName));

    const fromId = o.assigneeId;
    const fromName = o.assignee?.fullName ?? null;
    const reassign = !!fromId;
    const priority = body.priority ?? o.priority;
    const internalDeadlineAt =
      body.internalDeadlineAt !== undefined ? (body.internalDeadlineAt === null ? null : new Date(body.internalDeadlineAt)) : reassign ? o.internalDeadlineAt : defaultInternalDeadline(o.deadlineAt);

    // Guarded on the assignee read above, so two Leads pressing at once cannot both win.
    const { count } = await tx.order.updateMany({ where: { id: o.id, assigneeId: fromId }, data: { assigneeId: to.id, assignedAt: now, priority, internalDeadlineAt } });
    if (count !== 1) throw new AppError(409, CHANGED_MEANWHILE);

    const byName = (await tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
    const ticketsMoved = reassign ? await tx.ticket.count({ where: { orderId: o.id, status: 'OPEN', ownerSide: 'OPERATION' } }) : 0;
    const label = orderLabel(o);
    const line = reassign ? `Reassigned from ${fromName ?? 'someone'} to ${to.fullName} by ${byName}` : `Assigned to ${to.fullName} by ${byName}`;
    await tx.workEvent.create({
      data: {
        projectId: o.projectId,
        orderId: o.id,
        type: 'ASSIGNED',
        actorId: actor.id,
        meta: {
          side: 'OPERATION',
          orderId: o.id,
          orderNumber: label,
          ...(reassign ? { fromUserId: fromId, fromName } : {}),
          toUserId: to.id,
          toName: to.fullName,
          byName,
          priority,
          internalDeadlineAt: internalDeadlineAt?.toISOString() ?? null,
          ticketsMoved,
          line,
        } as Prisma.InputJsonValue,
        createdAt: now,
      },
    });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: reassign ? 'REASSIGN' : 'ASSIGN',
      actorId: actor.id,
      changes: {
        assigneeId: [fromId, to.id],
        priority: [o.priority, priority],
        internalDeadlineAt: [o.internalDeadlineAt?.toISOString() ?? null, internalDeadlineAt?.toISOString() ?? null],
      },
      meta: { projectId: o.projectId, teamId, orderNumber: label, ticketsMoved },
    });

    // T-298: the first assign is the cause New order not assigned waited for, so it closes here (the job also checks).
    const ticketCloses = await closeOrderTickets(tx, o.id, ['NEW_ORDER_UNASSIGNED'], actor.id, now);

    // v4 UI wording, Notifications: "Assigned" to the new assignee, "Reassigned away" to the old one; never the actor.
    const client = o.project.clientUserId;
    const base = { projectId: o.projectId, orderId: o.id, orderNumber: label, projectName: o.project.name, clientName: client, byId: actor.id, actorName: byName, time: now.toISOString() };
    const url = `/my-work?project=${o.projectId}`;
    const sends: { publish: () => Promise<void> }[] = [];
    // ADR 0136: no "New task" or "Task moved" alert for work that is already delivered.
    const delivered = o.opsStage === 'DELIVERED' || o.opsStage === 'DONE' || o.kamStatus === 'DELIVERED';
    if (!delivered && to.id !== actor.id) {
      const text = `${byName} assigned you ${client} #${label}`;
      sends.push(
        await notify(tx, [to.id], NOTIFICATION_TYPE.ORDER_ASSIGNED, { ...base, text, popup: true }, { push: { userIds: [to.id], notice: { title: 'New task', body: text, tag: `order-${o.id}`, url, type: NOTIFICATION_TYPE.ORDER_ASSIGNED } } }),
      );
    }
    if (!delivered && fromId && fromId !== actor.id) {
      const text = `${client} #${label} was given to ${to.fullName}`;
      sends.push(
        await notify(tx, [fromId], NOTIFICATION_TYPE.ORDER_REASSIGNED_AWAY, { ...base, text, popup: true }, { push: { userIds: [fromId], notice: { title: 'Task moved', body: text, tag: `order-${o.id}`, url, type: NOTIFICATION_TYPE.ORDER_REASSIGNED_AWAY } } }),
      );
    }
    const lead = (await opsLeadsOf(tx, [teamId])).get(teamId)?.id ?? null;
    const eventIds = [to.id, fromId, lead, actor.id].filter((x): x is string => !!x);
    return { o, to, fromId, priority, internalDeadlineAt, ticketsMoved, sends, eventIds, ticketCloses };
  });
  for (const p of out.ticketCloses) await p();

  // After the commit: the notices, then assignment.changed with ids only.
  for (const s of out.sends) {
    try {
      await s.publish();
    } catch (err) {
      console.error('Sending the assignment notice failed', orderId, (err as Error).message);
    }
  }
  try {
    await queueFanout({
      userIds: out.eventIds,
      event: { type: REALTIME_EVENT.ASSIGNMENT_CHANGED, orderId: out.o.id, projectId: out.o.projectId, assigneeId: out.to.id, fromUserId: out.fromId },
    });
  } catch (err) {
    console.error('Queueing assignment.changed failed', orderId, (err as Error).message);
  }

  return {
    orderId: out.o.id,
    assignee: { id: out.to.id, name: out.to.fullName },
    fromUserId: out.fromId,
    priority: out.priority,
    internalDeadlineAt: out.internalDeadlineAt,
    ticketsMoved: out.ticketsMoved,
    message: `Assigned to ${out.to.fullName}.`,
  };
};

// ───────────────────────── Route handlers ─────────────────────────

const idSchema = z.string().uuid();
const orderIdOf = (raw: unknown): string => {
  const id = idSchema.safeParse(raw);
  if (!id.success) throw new AppError(404, ORDER_NOT_FOUND);
  return id.data;
};
const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** GET /work/orders/:id/assign-list */
export const assignListHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await assignList(actor, tree, orderIdOf(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: 'Assign list', data });
});

/** POST /work/orders/:id/assign (assign and reassign) */
export const assignHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const orderId = orderIdOf(req.params.id);
  const data = await assignOrder(actor, tree, orderId, assignBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});
