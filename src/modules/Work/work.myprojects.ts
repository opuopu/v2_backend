import type { Request } from 'express';
import { z } from 'zod';
import type { OpsStage, OrderPriority, Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { dhakaDay, opsTeamOf } from '../Ticket/ticket.owner';
import { extraTeamWhere, opsLinkWhere, projectWhere, workScope } from './work.access';
import { assignedToWhere, assigneesSelect, toRefs } from './work.assignees';
import { isOpsMember, teamOrderWhere } from './work.desk';
import { dueDateOf, isDueSoon, orderLate } from './work.late';
import { boardTeamsOf, CLOSED_STAGES, isClosedStage, STAGE_LABEL } from './work.stage';

// T-335: the "My projects" section of the three Operation dashboards (GET /work/my-projects). Read-only.
//
//  Who and what (worked out from the caller alone; `teamId` can only narrow a Lead or Manager to one of their teams):
//    MEMBER   their own: orders assigned to them, the open current order of projects they help on, and Maintenance
//             projects they are linked to (an order's assignee or a helper), inside the project access rule.
//    LEAD     every order and Maintenance project of the teams they lead or stand in for (the board rule).
//    MANAGER  the same for every team under their line (Super Admin: every Operation team).
//    Anyone outside Operation gets 403.
//
//  running      orders that are not Delivered or Done, on projects that are not Maintenance.
//  maintenance  projects with status Maintenance. Assigned people are the helpers a Lead added and the assignees of
//               the project's orders: the same link that lets a member open the project. No link: unassigned.
//  delivered    orders that moved to Delivered in the last 30 days and are still closed, newest first. A revision
//               reopens the order, so it leaves this list and is back in running.
//
//  Late is the one rule of work.late.ts. Every count is the length of its list; a team's counts are its rows.
//
//  T-347 / ADR 0086 (one design for the three dashboards):
//    running[].people     the assignee and the project's helpers: everyone the row counts for.
//    running[].atRisk     the Due soon rule of work.late.ts (a late order is never at risk).
//    openTicket           the project's thread waits on Operation (the turn is on Operation, or a Client issue is
//                         open): the My tickets rule for Operation, on running and Maintenance rows.
//    counts               also atRisk and qcWaiting (running rows in QC). ADR 0091: no openTickets figure.
//    members              LEAD and MANAGER only: one row per active member of the teams, plus anyone else on a row.
//                         Each figure is the number of rows of that person's filtered list (a project with several
//                         people counts for each of them), so a figure always equals the list it opens.

const DAY = 24 * 60 * 60 * 1000;
export const DELIVERED_WINDOW_DAYS = 30;
export const PROJECTS_NOT_ALLOWED = 'My projects is for the Operation team.';
export const PROJECTS_TEAM_NOT_YOURS = 'You can only see the projects of your own teams.';

export type MyProjectsRole = 'MEMBER' | 'LEAD' | 'MANAGER';
type Person = { id: string; name: string };

const PRIORITY_RANK: Record<OrderPriority, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

const orderSelect = {
  id: true,
  projectId: true,
  opsStage: true,
  priority: true,
  deadlineAt: true,
  internalDeadlineAt: true,
  progress: true,
  lastLogAt: true,
  deliveredByTeamId: true,
  assignee: { select: { id: true, fullName: true } },
  assignees: assigneesSelect,
  project: {
    select: { teamId: true, extraTeams: { select: { teamId: true } }, name: true, clientUserId: true, profileName: true, status: true, helpers: { orderBy: { createdAt: 'asc' }, select: { user: { select: { id: true, fullName: true } } } } },
  },
} as const satisfies Prisma.OrderSelect;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const maintenanceSelect = {
  id: true,
  name: true,
  clientUserId: true,
  profileName: true,
  teamId: true,
  extraTeams: { select: { teamId: true } },
  helpers: { orderBy: { createdAt: 'asc' }, select: { user: { select: { id: true, fullName: true } } } },
  orders: { select: { id: true, lastLogAt: true, assignees: assigneesSelect } },
  currentOrder: { select: { id: true, opsStage: true, progress: true, deliveredByTeamId: true } },
} as const satisfies Prisma.ProjectSelect;

/**
 * A project's Operation team is in `teams`: its current order's Delivered By team, else the project's own team, or
 * (ADR 0142) one of its extra Operation teams.
 */
const projectTeamWhere = (teams: string[]): Prisma.ProjectWhereInput => ({
  OR: [
    { currentOrder: { deliveredByTeamId: { in: teams } } },
    { teamId: { in: teams }, OR: [{ currentOrderId: null }, { currentOrder: { deliveredByTeamId: null } }] },
    extraTeamWhere(teams),
  ],
});

const NOT_MAINTENANCE: Prisma.ProjectWhereInput = { status: { not: 'MAINTENANCE' } };

export const myProjects = async (actor: Actor, tree: OrgTree, opts: { teamId?: string; now?: Date } = {}) => {
  const now = opts.now ?? new Date();
  const scope = workScope(actor, tree);
  let teams = await boardTeamsOf(actor, tree, now);
  const role: MyProjectsRole = teams.length === 0 ? 'MEMBER' : actor.systemRole === 'SUPER_ADMIN' || scope.opsManagedTeams.size > 0 ? 'MANAGER' : 'LEAD';
  if (role === 'MEMBER' && !isOpsMember(actor, tree)) throw new AppError(403, PROJECTS_NOT_ALLOWED);
  if (opts.teamId) {
    teams = teams.filter((t) => t === opts.teamId);
    if (teams.length === 0) throw new AppError(403, PROJECTS_TEAM_NOT_YOURS);
  }
  const me = scope.userId ?? actor.id;
  const visible = projectWhere(scope);

  // The orders and Maintenance projects of the caller's scope. A member's are matched on the person, never on a team.
  // ADR 0142: a Lead's also include the orders of projects where their team is an extra team.
  // ADR 0147: only orders of the Current KAM tab (or made in the portal), open and delivered alike.
  const ownOrders: Prisma.OrderWhereInput = {
    AND: [role === 'MEMBER' ? { AND: [assignedToWhere(me), { project: visible }] } : { OR: [teamOrderWhere(teams), { project: extraTeamWhere(teams) }] }, currentTabOrderWhere()],
  };
  const maintenanceWhere: Prisma.ProjectWhereInput =
    role === 'MEMBER' ? { AND: [visible, { status: 'MAINTENANCE' }, opsLinkWhere(me)] } : { AND: [{ status: 'MAINTENANCE' }, projectTeamWhere(teams)] };

  const [open, helping, maintenanceRows, deliveredEvents, teamRows] = await Promise.all([
    prisma.order.findMany({ where: { AND: [ownOrders, { opsStage: { notIn: [...CLOSED_STAGES] }, project: NOT_MAINTENANCE }] }, select: orderSelect }),
    role === 'MEMBER'
      ? prisma.projectHelper.findMany({
          where: { userId: me, project: { AND: [visible, NOT_MAINTENANCE, { currentOrder: { opsStage: { notIn: [...CLOSED_STAGES] }, NOT: assignedToWhere(me), AND: [currentTabOrderWhere()] } }] } },
          select: { project: { select: { currentOrder: { select: orderSelect } } } },
        })
      : Promise.resolve([]),
    prisma.project.findMany({ where: maintenanceWhere, select: maintenanceSelect }),
    prisma.workEvent.findMany({
      where: {
        type: 'STAGE_CHANGED',
        createdAt: { gte: new Date(now.getTime() - DELIVERED_WINDOW_DAYS * DAY), lte: now },
        meta: { path: ['to'], equals: 'DELIVERED' },
        order: { AND: [ownOrders, { opsStage: { in: [...CLOSED_STAGES] }, kamStatus: { not: 'CANCELLED' } }] },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, order: { select: orderSelect } },
    }),
    role === 'MEMBER' ? Promise.resolve([]) : prisma.orgUnit.findMany({ where: { id: { in: teams } }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
  ]);

  // Last Operation work on a Maintenance project: its newest Daily log or work update, else an order's last log.
  const maintenanceIds = maintenanceRows.map((p) => p.id);
  const lastPosts = maintenanceIds.length
    ? await prisma.workItem.groupBy({
        by: ['projectId'],
        where: { projectId: { in: maintenanceIds }, fromSide: 'OPERATION', kind: { in: ['DAILY_LOG', 'WORK_UPDATE'] }, cancelledAt: null },
        _max: { createdAt: true },
      })
    : [];
  const lastPostOf = new Map(lastPosts.map((r) => [r.projectId, r._max.createdAt]));

  // The projects whose thread waits on Operation (the My tickets rule for Operation, ADR 0070 §6).
  const rowProjectIds = [...new Set([...open.map((o) => o.projectId), ...helping.flatMap((h) => (h.project.currentOrder ? [h.project.currentOrder.projectId] : [])), ...maintenanceIds])];
  const waitingRows = rowProjectIds.length
    ? await prisma.project.findMany({
        where: { id: { in: rowProjectIds }, workOpen: true, OR: [{ threadTurn: { side: 'OPERATION' } }, { tickets: { some: { status: 'OPEN', type: 'CLIENT_ISSUE' } } }] },
        select: { id: true },
      })
    : [];
  const waiting = new Set(waitingRows.map((p) => p.id));

  const today = dhakaDay(now).getTime();
  // ADR 0142: the row's own team, the project's other (extra) teams, and whether the row is here only through an extra team.
  const teamsOf = (teamId: string | null, extras: { teamId: string }[]) => {
    const extraTeamIds = extras.map((x) => x.teamId).filter((t) => t !== teamId);
    const extraTeam = role !== 'MEMBER' && !(teamId && teams.includes(teamId)) && extraTeamIds.some((t) => teams.includes(t));
    return { teamId, extraTeamIds, extraTeam };
  };
  const person = (u: { id: string; fullName: string } | null): Person | null => (u ? { id: u.id, name: u.fullName } : null);
  const base = (o: OrderRow) => ({
    orderId: o.id,
    projectId: o.projectId,
    client: o.project.clientUserId,
    profileName: o.project.profileName,
    projectName: o.project.name,
    ...teamsOf(opsTeamOf({ order: o, project: o.project }), o.project.extraTeams),
    assignee: person(o.assignee),
    assignees: toRefs(o.assignees),
    mine: o.assignees.some((a) => a.userId === actor.id),
  });

  const peopleOn = (o: OrderRow): Person[] => {
    const all = new Map<string, Person>();
    for (const a of toRefs(o.assignees)) all.set(a.id, a);
    for (const h of o.project.helpers) all.set(h.user.id, { id: h.user.id, name: h.user.fullName });
    return [...all.values()];
  };
  const runningRow = (o: OrderRow, helper: boolean) => {
    const due = orderLate(o, now);
    return {
      ...base(o),
      stage: o.opsStage as OpsStage,
      stageLabel: STAGE_LABEL[o.opsStage],
      priority: o.priority,
      dueAt: o.deadlineAt ?? dueDateOf(o),
      late: due.late,
      lateMinutes: due.late ? Math.max(1, Math.round(due.lateMs / 60_000)) : null,
      progress: o.progress,
      noLogToday: o.opsStage === 'IN_PROGRESS' && (!o.lastLogAt || dhakaDay(o.lastLogAt).getTime() !== today),
      helper,
      atRisk: !due.late && isDueSoon(o, now),
      openTicket: waiting.has(o.projectId),
      people: peopleOn(o),
    };
  };
  const running = [
    ...open.map((o) => runningRow(o, false)),
    ...helping.flatMap((h) => (h.project.currentOrder ? [runningRow(h.project.currentOrder, true)] : [])),
  ].sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity) || a.client.localeCompare(b.client));

  const mayAssign = role !== 'MEMBER' && actor.systemRole !== 'VIEWER';
  const maintenance = maintenanceRows
    .map((p) => {
      const people = new Map<string, Person>();
      for (const o of p.orders) for (const a of toRefs(o.assignees)) people.set(a.id, a);
      for (const h of p.helpers) people.set(h.user.id, { id: h.user.id, name: h.user.fullName });
      const times = [lastPostOf.get(p.id) ?? null, ...p.orders.map((o) => o.lastLogAt)].filter((d): d is Date => !!d).map((d) => d.getTime());
      const current = p.currentOrder && !isClosedStage(p.currentOrder.opsStage) ? p.currentOrder : null;
      return {
        projectId: p.id,
        client: p.clientUserId,
        profileName: p.profileName,
        projectName: p.name,
        ...teamsOf(p.currentOrder?.deliveredByTeamId ?? p.teamId, p.extraTeams),
        assignees: [...people.values()],
        unassigned: people.size === 0,
        lastWorkAt: times.length ? new Date(Math.max(...times)) : null,
        // The open order a Daily log from this row is written on; none for a project made by hand.
        orderId: current?.id ?? null,
        progress: current?.progress ?? null,
        canAssign: mayAssign,
        openTicket: waiting.has(p.id),
      };
    })
    // Unassigned first, then the one nobody has worked on for the longest.
    .sort((a, b) => Number(b.unassigned) - Number(a.unassigned) || (a.lastWorkAt?.getTime() ?? 0) - (b.lastWorkAt?.getTime() ?? 0) || a.client.localeCompare(b.client));

  // Newest delivery of each order (the events come newest first).
  const seen = new Set<string>();
  const delivered = deliveredEvents.flatMap((e) => {
    if (!e.order || seen.has(e.order.id)) return [];
    seen.add(e.order.id);
    return [{ ...base(e.order), deliveredAt: e.createdAt }];
  });

  const count = (teamId?: string) => {
    // ADR 0142: a team counts the rows of its extra-team projects too; the totals count each row once.
    const of = <T extends { teamId: string | null; extraTeamIds: string[] }>(rows: T[]) => (teamId ? rows.filter((r) => r.teamId === teamId || r.extraTeamIds.includes(teamId)) : rows);
    const run = of(running);
    const maint = of(maintenance);
    return {
      running: run.length,
      late: run.filter((r) => r.late).length,
      maintenance: maint.length,
      delivered: of(delivered).length,
      atRisk: run.filter((r) => r.atRisk).length,
      qcWaiting: run.filter((r) => r.stage === 'QC').length,
    };
  };

  // T-347: the Lead's table, one row per person. A project with several people counts for each of them.
  const memberRows =
    role === 'MEMBER'
      ? []
      : await prisma.membership.findMany({
          where: { unitId: { in: teams }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
          orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
          select: { unitId: true, user: { select: { id: true, fullName: true } } },
        });
  const crew = new Map<string, Person & { teamId: string | null }>();
  for (const m of memberRows) if (!crew.has(m.user.id)) crew.set(m.user.id, { id: m.user.id, name: m.user.fullName, teamId: m.unitId });
  if (role !== 'MEMBER') {
    for (const r of running) for (const p of r.people) if (!crew.has(p.id)) crew.set(p.id, { ...p, teamId: r.teamId });
    for (const r of maintenance) for (const p of r.assignees) if (!crew.has(p.id)) crew.set(p.id, { ...p, teamId: r.teamId });
  }
  const members = [...crew.values()]
    .map((p) => {
      const run = running.filter((r) => r.people.some((x) => x.id === p.id));
      const maint = maintenance.filter((r) => r.assignees.some((x) => x.id === p.id));
      return {
        person: { id: p.id, name: p.name },
        teamId: p.teamId,
        activeOrders: run.length,
        maintenance: maint.length,
        late: run.filter((r) => r.late).length,
        atRisk: run.filter((r) => r.atRisk).length,
        qcWaiting: run.filter((r) => r.stage === 'QC').length,
      };
    })
    // Worst first: late, then at risk; then by name.
    .sort((a, b) => b.late - a.late || b.atRisk - a.atRisk || a.person.name.localeCompare(b.person.name));

  return {
    role,
    deliveredDays: DELIVERED_WINDOW_DAYS,
    counts: count(),
    teams: teamRows.map((t) => ({ teamId: t.id, teamName: t.name, ...count(t.id) })),
    members,
    running,
    maintenance,
    delivered,
  };
};

const idSchema = z.string().uuid();

/** GET /work/my-projects?teamId= */
export const myProjectsHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const team = typeof req.query.teamId === 'string' ? idSchema.safeParse(req.query.teamId) : null;
  if (team && !team.success) throw new AppError(403, PROJECTS_TEAM_NOT_YOURS);
  sendResponse(res, { statusCode: 200, success: true, message: 'My projects', data: await myProjects(req.actor, req.orgTree, { teamId: team?.data }) });
});
