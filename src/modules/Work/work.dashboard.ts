import type { Request } from 'express';
import { USES_PROJECT_TEAM } from './work.orderTeam';
import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf, isLive } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ACTIVE as RUNNING_ISSUE, visible as visibleIssues } from '../Issue/issue.list';
import { currentTabOrderWhere, listBaseWhere, OPEN_PROJECT_WHERE, visibleWhere } from '../Project/project.service';
import { opsTeamOf, opsTicketTeamsOf } from '../Ticket/ticket.owner';
import { extraTeamWhere, managedTeamIds, workScope, type Side } from './work.access';
import { dhakaToday } from './work.assign';
import { qcTooLong, unassignedTooLong } from './work.attention';
import { opsDeskNewOrderWhere, opsDeskTicketWhere, orderLabel } from './work.desk';
import { isDueSoon, isLateOrder } from './work.late';
import { BOARD_STAGES } from './work.stage';
import { opsWaitingByTeam } from './work.threads';

// T-322: the team dashboard (GET /work/dashboard). Read-only.
//
//  Who sees which teams:
//    Super Admin                                   every active Sales and Operation team
//    Head or Deputy of an Operation line/department every Operation team under it
//    Head, Deputy or Manager of a Sales line/department every Sales team under it
//    Head or Deputy of a team                      that team
//  A person can be several of these; the teams are the union. Anyone else (a plain member, a Viewer who leads
//  nothing, a blocked or deleted account) gets 403. The team list is worked out from the caller's own memberships
//  only; the request carries no team filter.
//
//  Every figure is the size of the list its box opens, counted with that list's own filter:
//    Open projects, value, Sales Unassigned   the projects list (current sheet tab, no dropped rows, the caller's
//                                             own visibility) with status=open
//    (ADR 0091: there is no Open tickets figure; the project thread is the ticket.)
//    Unassigned, Operation team               the Ops desk "New orders" list of that team
//    Running issues, Operation team           the Issues list with teamId and an open status
//    Running issues, Sales team               the Issues list with salesTeamId and an open status

//
//  T-327 / ADR 0068 §8: `oversight`, the Operation Manager's view, is sent when the caller's teams hold at least one
//  Operation team. It is worked out for the same teams as everything above (the caller's own memberships), so a Lead
//  gets one row, a Manager every team under their line, and nobody a team outside their scope.
//    teams[].activeOrders        orders on the board of the team (the board's own team rule)
//    late, atRisk                the Late and Due soon rules of My dashboard (ADR 0068 §2), on those orders
//    qcWaiting, qcOver8h         in QC, and in QC for more than 8 hours (the Needs attention rule)
//    unassignedOver3h            nobody assigned for more than 3 hours (the Needs attention rule)
//    escalations                 the team's open Escalations
//    leader, backup, warning     the team's Head, who stands in, and one sentence when either is missing or away
//    peopleIn / people           active members not marked off today / all active members
//    waitingOnOps, waitingOnSales  ADR 0094: open project threads whose turn is on Operation (or with an open Client
//                                issue) / on Sales, by the team of the current order
//    week, lastWeek              deliveries in the last 7 days and the 7 before: on-time %, revisions, average delay
//    escalations                 the open Escalation tickets of those teams, oldest first; `canAnswer` is the close rule
//                                of POST /tickets/:id/resolve (the Manager above the team, or the Super Admin)

export const DASHBOARD_NOT_ALLOWED = 'Only a Team Lead, a Manager or the Super Admin can see the dashboard.';

export type DashboardScope = 'ALL' | 'MANAGER' | 'LEAD';
type Counts = { openProjects: number; runningIssues: number; manpower: number; unassigned: number; valueCents: number };
export type DashboardTeam = { teamId: string; teamName: string; side: Side; parentName: string | null } & Counts;

const sideOf = (tree: OrgTree, unitId: string): Side | null => {
  const kind = departmentKindOf(tree, unitId);
  return kind === 'OPERATION' || kind === 'SALES' ? kind : null;
};

/** The teams the caller's dashboard shows, or null when they have no dashboard. Inactive teams are left out. */
export const dashboardTeams = (actor: Actor, tree: OrgTree): { scope: DashboardScope; teams: Map<string, Side> } | null => {
  if (!isLive(actor)) return null;
  const teams = new Map<string, Side>();
  const add = (id: string) => {
    const node = tree.get(id);
    const side = node && node.type === 'TEAM' && node.isActive ? sideOf(tree, id) : null;
    if (side) teams.set(id, side);
  };
  if (actor.systemRole === 'SUPER_ADMIN') {
    for (const n of tree.values()) add(n.id);
    return { scope: 'ALL', teams };
  }
  // `leads`: every Sales or Operation team the person is Head, Deputy or Manager of, or of a unit above it.
  const leads = workScope(actor, tree).leads;
  if (leads.size === 0) return null;
  for (const id of leads) add(id);
  return { scope: managedTeamIds(actor, tree).length > 0 ? 'MANAGER' : 'LEAD', teams };
};

/** Whether GET /work/dashboard lets the caller in. Also the `canSeeDashboard` flag on /auth/me/access. */
export const canSeeDashboard = (actor: Actor, tree: OrgTree): boolean => dashboardTeams(actor, tree) !== null;

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
type Named = { id: string; name: string };
type Week = { delivered: number; onTimePct: number | null; revisions: number; avgDelayHours: number | null };
export type OversightTeam = {
  teamId: string;
  teamName: string;
  parentName: string | null;
  leader: Named | null;
  leaderAway: boolean;
  backup: Named | null;
  backupOff: boolean;
  warning: string | null;
  activeOrders: number;
  late: number;
  atRisk: number;
  qcWaiting: number;
  qcOver8h: number;
  unassignedOver3h: number;
  escalations: number;
  waitingOnOps: number;
  waitingOnSales: number;
  people: number;
  peopleIn: number;
  week: Week;
  lastWeek: Week;
};

/** One sentence when the team's Lead or backup is missing or away; null when both are in place. */
export const leaderWarning = (t: { leader: Named | null; leaderAway: boolean; backup: Named | null; backupOff: boolean }): string | null => {
  if (!t.leader) return t.backup ? 'No leader' : 'No leader and no backup';
  if (t.leaderAway && !t.backup) return 'Leader away, no backup';
  if (t.leaderAway && t.backupOff) return 'Leader away, backup off today';
  if (t.leaderAway) return 'Leader away';
  if (!t.backup) return 'No backup set';
  return null;
};

const weekOf = (rows: { at: Date; deadlineAt: Date | null }[], revisions: number): Week => {
  const dated = rows.filter((r): r is { at: Date; deadlineAt: Date } => r.deadlineAt !== null);
  const lateBy = dated.map((r) => r.at.getTime() - r.deadlineAt.getTime()).filter((ms) => ms > 0);
  return {
    delivered: rows.length,
    onTimePct: dated.length ? Math.round(((dated.length - lateBy.length) / dated.length) * 100) : null,
    revisions,
    avgDelayHours: lateBy.length ? Math.round((lateBy.reduce((a, b) => a + b, 0) / lateBy.length / HOUR_MS) * 10) / 10 : null,
  };
};

/** T-327: the Manager's figures for these Operation teams. */
const oversightOf = async (
  actor: Actor,
  tree: OrgTree,
  ops: string[],
  names: Map<string, { name: string; parentName: string | null }>,
  escalationRows: EscalationRow[],
  now: Date,
) => {
  // ADR 0142: an order also shows for each extra Operation team of its project (active, late, due soon, delivered).
  // ADR 0147: only orders of the Current KAM tab (or made in the portal), for the stages and the deliveries alike.
  const byTeam: Prisma.OrderWhereInput = {
    AND: [
      { OR: [{ deliveredByTeamId: { in: ops } }, { ...USES_PROJECT_TEAM, project: { teamId: { in: ops } } }, { project: extraTeamWhere(ops) }] },
      currentTabOrderWhere(),
    ],
  };
  const day = dhakaToday(now);
  const [orders, members, backups, events, waiting] = await Promise.all([
    prisma.order.findMany({
      where: { opsStage: { in: [...BOARD_STAGES] }, ...byTeam },
      select: {
        opsStage: true,
        assignees: { select: { userId: true } },
        deadlineAt: true,
        internalDeadlineAt: true,
        createdAt: true,
        updatedAt: true,
        deliveredByTeamId: true,
        project: { select: { teamId: true, extraTeams: { select: { teamId: true } } } },
        tickets: { where: { status: 'OPEN', type: 'QC_WAITING' }, select: { type: true, ownerSide: true, openedAt: true } },
      },
    }),
    prisma.membership.findMany({
      where: { unitId: { in: ops }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
      orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
      select: { unitId: true, position: true, user: { select: { id: true, fullName: true } } },
    }),
    prisma.leadBackup.findMany({
      where: { teamId: { in: ops }, awayTo: { gte: day }, backupUser: { accountStatus: 'ACTIVE', deletedAt: null } },
      orderBy: [{ awayFrom: 'asc' }, { createdAt: 'desc' }],
      select: { teamId: true, awayFrom: true, backupUser: { select: { id: true, fullName: true } } },
    }),
    // Deliveries and revisions of the last two weeks, from the stage log (every stage change writes one line).
    prisma.workEvent.findMany({
      where: {
        type: 'STAGE_CHANGED',
        createdAt: { gte: new Date(now.getTime() - 2 * WEEK_MS), lte: now },
        OR: [{ meta: { path: ['to'], equals: 'DELIVERED' } }, { meta: { path: ['to'], equals: 'REVISION' } }],
        order: byTeam,
      },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, meta: true, orderId: true, order: { select: { deadlineAt: true, deliveredByTeamId: true, project: { select: { teamId: true, extraTeams: { select: { teamId: true } } } } } } },
    }),
    opsWaitingByTeam(ops),
  ]);
  const userIds = [...new Set(members.map((m) => m.user.id))];
  const off = userIds.length ? await prisma.opsOffDay.findMany({ where: { userId: { in: userIds }, day }, select: { userId: true } }) : [];
  const offSet = new Set(off.map((o) => o.userId));

  const blank = () => ({ activeOrders: 0, late: 0, atRisk: 0, qcWaiting: 0, qcOver8h: 0, unassignedOver3h: 0 });
  const figures = new Map(ops.map((id) => [id, blank()]));
  // The totals count each order once, however many of these teams it shows under.
  const once = blank();
  for (const o of orders) {
    const main = opsTeamOf({ order: o, project: o.project });
    const f = figures.get(main ?? '');
    const extras = extraOf(o.project, main).flatMap((id) => figures.get(id) ?? []);
    if (!f && !extras.length) continue;
    const late = isLateOrder(o, now);
    const soon = !late && isDueSoon(o, now);
    for (const t of f ? [f, once, ...extras] : [once, ...extras]) {
      t.activeOrders += 1;
      if (late) t.late += 1;
      else if (soon) t.atRisk += 1;
    }
    // QC and assigning are the main team's work.
    if (!f) continue;
    for (const t of [f, once]) {
      if (o.opsStage === 'QC') t.qcWaiting += 1;
      if (qcTooLong(o, now)) t.qcOver8h += 1;
      if (unassignedTooLong(o, now)) t.unassignedOver3h += 1;
    }
  }

  // An order counts once a week for its delivery (the first one), and once per move to Revision.
  type Bucket = { delivered: Map<string, { at: Date; deadlineAt: Date | null }>; revisions: number };
  const weeks = new Map(ops.map((id) => [id, { week: { delivered: new Map(), revisions: 0 } as Bucket, lastWeek: { delivered: new Map(), revisions: 0 } as Bucket }]));
  const weekStart = now.getTime() - WEEK_MS;
  for (const e of events) {
    if (!e.order || !e.orderId) continue;
    const main = opsTeamOf({ order: e.order, project: e.order.project });
    const revision = (e.meta as { to?: string } | null)?.to === 'REVISION';
    const recent = e.createdAt.getTime() >= weekStart;
    // The main team gets the delivery and the revisions; an extra team of the project sees the delivery too.
    for (const id of [main, ...(revision ? [] : extraOf(e.order.project, main))]) {
      const w = weeks.get(id ?? '');
      if (!w) continue;
      const bucket = recent ? w.week : w.lastWeek;
      if (revision) bucket.revisions += 1;
      else if (!bucket.delivered.has(e.orderId)) bucket.delivered.set(e.orderId, { at: e.createdAt, deadlineAt: e.order.deadlineAt });
    }
  }

  const escalations = new Map<string, number>();
  for (const t of escalationRows) bump(escalations, t.teamId, 1);

  const teams: OversightTeam[] = ops.map((id) => {
    const mine = members.filter((m) => m.unitId === id);
    const person = (m: (typeof mine)[number] | undefined): Named | null => (m ? { id: m.user.id, name: m.user.fullName } : null);
    const leader = person(mine.find((m) => m.position === 'HEAD'));
    const rows = backups.filter((b) => b.teamId === id);
    const covering = rows.find((b) => b.awayFrom.getTime() <= day.getTime());
    // Who stands in: the backup of the away dates covering today, else the next ones set, else the team's Deputy.
    const set = covering ?? rows[0];
    const backup: Named | null = set ? { id: set.backupUser.id, name: set.backupUser.fullName } : person(mine.find((m) => m.position === 'DEPUTY'));
    const lead = { leader, leaderAway: !!leader && (!!covering || offSet.has(leader.id)), backup, backupOff: !!backup && offSet.has(backup.id) };
    const people = new Set(mine.map((m) => m.user.id));
    const w = weeks.get(id)!;
    return {
      teamId: id,
      teamName: names.get(id)?.name ?? '',
      parentName: names.get(id)?.parentName ?? null,
      ...lead,
      warning: leaderWarning(lead),
      ...figures.get(id)!,
      escalations: escalations.get(id) ?? 0,
      waitingOnOps: waiting.get(id)?.waitingOnOps ?? 0,
      waitingOnSales: waiting.get(id)?.waitingOnSales ?? 0,
      people: people.size,
      peopleIn: [...people].filter((u) => !offSet.has(u)).length,
      week: weekOf([...w.week.delivered.values()], w.week.revisions),
      lastWeek: weekOf([...w.lastWeek.delivered.values()], w.lastWeek.revisions),
    };
  });
  const sum = (k: 'waitingOnOps' | 'waitingOnSales') => teams.reduce((n, t) => n + t[k], 0);
  const managed = workScope(actor, tree).opsManagedTeams;
  return {
    totals: { ...once, escalations: escalationRows.length, waitingOnOps: sum('waitingOnOps'), waitingOnSales: sum('waitingOnSales') },
    teams,
    escalations: escalationRows.map((t) => {
      const teamId = t.teamId;
      return {
        id: t.id,
        projectId: t.projectId,
        orderId: t.orderId,
        orderNumber: t.order ? orderLabel(t.order) : null,
        client: t.project.clientUserId,
        projectName: t.project.name,
        teamId,
        teamName: names.get(teamId ?? '')?.name ?? null,
        openedAt: t.openedAt,
        ageMinutes: Math.max(0, Math.round((now.getTime() - t.openedAt.getTime()) / 60_000)),
        openedBy: t.openedBy?.fullName ?? null,
        canAnswer: actor.systemRole === 'SUPER_ADMIN' || (actor.systemRole !== 'VIEWER' && !!teamId && managed.has(teamId)),
      };
    }),
  };
};

const opsTicketSelect = {
  id: true,
  type: true,
  ownerSide: true,
  projectId: true,
  orderId: true,
  openedAt: true,
  openedBy: { select: { fullName: true } },
  order: { select: { assigneeId: true, assignees: { orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { userId: true } }, deliveredByTeamId: true, orderNumber: true, orderKey: true } },
  project: { select: { teamId: true, name: true, clientUserId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const satisfies Prisma.TicketSelect;
/** An open Escalation and the team whose service line it waits on (`opsTicketTeamsOf`). */
type EscalationRow = Prisma.TicketGetPayload<{ select: typeof opsTicketSelect }> & { teamId: string | null };

/** ADR 0142: the extra Operation teams of a project, without the team the order already counts for. */
const extraOf = (p: { extraTeams?: { teamId: string }[] }, main: string | null): string[] => [...new Set((p.extraTeams ?? []).map((t) => t.teamId))].filter((t) => t !== main);

const bump = (into: Map<string, number>, key: string | null | undefined, by: number) => {
  if (key) into.set(key, (into.get(key) ?? 0) + by);
};

export const dashboard = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  const found = dashboardTeams(actor, tree);
  if (!found) throw new AppError(403, DASHBOARD_NOT_ALLOWED);
  const { scope, teams } = found;
  const ids = [...teams.keys()];
  const ops = ids.filter((id) => teams.get(id) === 'OPERATION');
  const sales = ids.filter((id) => teams.get(id) === 'SALES');
  const inOps: Prisma.ProjectWhereInput = { teamId: { in: ops } };
  const inSales: Prisma.ProjectWhereInput = { profile: { salesTeamId: { in: sales } } };
  const onTeams: Prisma.ProjectWhereInput = { OR: [inOps, inSales] };
  // The open projects of the projects list, as the caller sees it: only narrower than the teams above.
  const openIn = (...more: Prisma.ProjectWhereInput[]): Prisma.ProjectWhereInput => ({
    AND: [visibleWhere(actor, tree), listBaseWhere(), OPEN_PROJECT_WHERE, ...more],
  });

  const [units, opsOpen, salesOpen, salesNoTeam, issueRows, memberRows, orderGroups, openTotal, escalationTickets, extraOpen] = await Promise.all([
    prisma.orgUnit.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, name: true, parent: { select: { name: true } } } }),
    prisma.project.groupBy({ by: ['teamId'], where: openIn(inOps), _count: { _all: true }, _sum: { valueCents: true } }),
    // A project reaches its Sales team through its profile, so Sales counts are grouped by profile first.
    prisma.project.groupBy({ by: ['profileId'], where: openIn(inSales), _count: { _all: true }, _sum: { valueCents: true } }),
    prisma.project.groupBy({ by: ['profileId'], where: openIn(inSales, { teamId: null }), _count: { _all: true } }),
    // The Issues list, whatever the project's status or sheet tab: an Operation team by the issue's own team, a
    // Sales team by the Sales team of the issue's project.
    prisma.issueEntry.findMany({
      where: {
        AND: [
          visibleIssues(actor, tree),
          { status: { in: [...RUNNING_ISSUE] } },
          { OR: [{ teamId: { in: ops } }, { project: { profile: { salesTeamId: { in: sales } } } }] },
        ],
      },
      select: { id: true, teamId: true, project: { select: { profile: { select: { salesTeamId: true } } } } },
    }),
    prisma.membership.findMany({
      where: { unitId: { in: ids }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
      select: { unitId: true, userId: true },
    }),
    // The Ops desk "New orders" filter itself: an order belongs to its Delivered By team, else the project's team.
    prisma.order.groupBy({ by: ['deliveredByTeamId', 'projectId'], where: { AND: [opsDeskNewOrderWhere(ops), currentTabOrderWhere()] }, _count: { _all: true } }),
    // Each open project once, whichever of its two teams brought it in.
    prisma.project.aggregate({ where: openIn(onTeams), _count: { _all: true }, _sum: { valueCents: true } }),
    // The open Escalations of the Operation teams (the Manager's box). 2026-12-30: also those on an order one of whose members
    // is in an extra team of the project that is one of these teams; `opsTicketTeamsOf` places each below.
    prisma.ticket.findMany({
      where: {
        type: 'ESCALATION',
        OR: [
          opsDeskTicketWhere(ops),
          { status: 'OPEN', ownerSide: 'OPERATION', project: { extraTeams: { some: { teamId: { in: ops } } } }, order: { assignees: { some: { user: { memberships: { some: { unitId: { in: ops } } } } } } } },
        ],
      },
      orderBy: { openedAt: 'asc' },
      select: opsTicketSelect,
    }),
    // ADR 0142: open projects where one of these Operation teams is an extra team. Counted for that team, without value.
    // The projects list's visibility rule knows only the main team; an extra team of the project may see it (ADR 0142),
    // and `ops` holds only teams the caller leads or manages, so the list filter is used without it.
    ops.length
      ? prisma.project.findMany({
          where: { AND: [listBaseWhere(), OPEN_PROJECT_WHERE, extraTeamWhere(ops)] },
          select: { teamId: true, profile: { select: { salesTeamId: true } }, extraTeams: { select: { teamId: true } } },
        })
      : Promise.resolve([]),
  ]);

  // Lookups for the grouped rows: profile → Sales team, project → Operation team.
  const profileIds = [...new Set([...salesOpen, ...salesNoTeam].map((g) => g.profileId).filter((x): x is string => !!x))];
  const projectIds = [...new Set(orderGroups.filter((g) => !g.deliveredByTeamId).map((g) => g.projectId))];
  const [profiles, projects] = await Promise.all([
    profileIds.length ? prisma.profile.findMany({ where: { id: { in: profileIds } }, select: { id: true, salesTeamId: true } }) : [],
    projectIds.length ? prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, teamId: true } }) : [],
  ]);
  const salesTeamOf = new Map(profiles.map((p) => [p.id, p.salesTeamId]));
  const projectOf = new Map(projects.map((p) => [p.id, { teamId: p.teamId }]));

  const openProjects = new Map<string, number>();
  const runningIssues = new Map<string, number>();
  const manpower = new Map<string, number>();
  const unassigned = new Map<string, number>();
  const valueCents = new Map<string, number>();
  /** Integer USD cents; a project with no value adds 0. */
  const cents = (v: bigint | null): number => (v === null ? 0 : Number(v));
  const inScope = (id: string | null | undefined): string | null => (id && teams.has(id) ? id : null);

  for (const g of opsOpen) {
    bump(openProjects, inScope(g.teamId), g._count._all);
    bump(valueCents, inScope(g.teamId), cents(g._sum.valueCents));
  }
  for (const g of salesOpen) {
    const teamId = inScope(g.profileId ? salesTeamOf.get(g.profileId) : null);
    bump(openProjects, teamId, g._count._all);
    bump(valueCents, teamId, cents(g._sum.valueCents));
  }
  // The value stays with the main team, so no team total counts a project twice. The company total counts it once:
  // a project the main teams above did not bring in adds 1 to the count and nothing to the value.
  let extraOnly = 0;
  for (const p of extraOpen) {
    for (const id of extraOf(p, p.teamId)) if (teams.get(id) === 'OPERATION') bump(openProjects, id, 1);
    const salesTeamId = p.profile?.salesTeamId ?? null;
    if (!(p.teamId && ops.includes(p.teamId)) && !(salesTeamId && sales.includes(salesTeamId))) extraOnly += 1;
  }
  for (const g of salesNoTeam) bump(unassigned, inScope(g.profileId ? salesTeamOf.get(g.profileId) : null), g._count._all);
  // An issue can sit under its Operation team and under the Sales team of its project: once in the totals.
  const issueIds = new Set<string>();
  for (const i of issueRows) {
    const salesTeamId = i.project?.profile?.salesTeamId ?? null;
    if (teams.get(i.teamId ?? '') === 'OPERATION') {
      bump(runningIssues, i.teamId, 1);
      issueIds.add(i.id);
    }
    if (teams.get(salesTeamId ?? '') === 'SALES') {
      bump(runningIssues, salesTeamId, 1);
      issueIds.add(i.id);
    }
  }
  for (const g of orderGroups) {
    const teamId = g.deliveredByTeamId ?? projectOf.get(g.projectId)?.teamId ?? null;
    if (teams.get(teamId ?? '') === 'OPERATION') bump(unassigned, teamId, g._count._all);
  }
  const people = new Set<string>();
  for (const m of memberRows) {
    bump(manpower, inScope(m.unitId), 1);
    people.add(m.userId);
  }

  const rows: DashboardTeam[] = units
    .filter((u) => teams.has(u.id))
    .map((u) => ({
      teamId: u.id,
      teamName: u.name,
      side: teams.get(u.id) as Side,
      parentName: u.parent?.name ?? null,
      openProjects: openProjects.get(u.id) ?? 0,
      runningIssues: runningIssues.get(u.id) ?? 0,
      manpower: manpower.get(u.id) ?? 0,
      unassigned: unassigned.get(u.id) ?? 0,
      valueCents: valueCents.get(u.id) ?? 0,
    }))
    .sort((a, b) => (a.side === b.side ? a.teamName.localeCompare(b.teamName) : a.side === 'OPERATION' ? -1 : 1));

  // Totals count each thing once: a project or an issue can show under its Operation team and its Sales
  // team, and a person can be in two of the teams.
  const totals: Counts = {
    openProjects: openTotal._count._all + extraOnly,
    runningIssues: issueIds.size,
    manpower: people.size,
    unassigned: rows.reduce((n, r) => n + r.unassigned, 0),
    valueCents: cents(openTotal._sum.valueCents),
  };
  const opsRows = rows.filter((r) => r.side === 'OPERATION');
  if (opsRows.length === 0) return { scope, teams: rows, totals };
  const escalationTeam = await opsTicketTeamsOf(prisma, escalationTickets);
  const oversight = await oversightOf(
    actor,
    tree,
    opsRows.map((r) => r.teamId),
    new Map(opsRows.map((r) => [r.teamId, { name: r.teamName, parentName: r.parentName }])),
    escalationTickets.map((t) => ({ ...t, teamId: escalationTeam.get(t.id) ?? null })).filter((t) => teams.get(t.teamId ?? '') === 'OPERATION'),
    now,
  );
  return { scope, teams: rows, totals, oversight };
};

/** GET /work/dashboard */
export const dashboardHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  sendResponse(res, { statusCode: 200, success: true, message: 'Dashboard retrieved', data: await dashboard(req.actor, req.orgTree) });
});
