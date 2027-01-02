import type { Request } from 'express';
import { z } from 'zod';
import { USES_PROJECT_TEAM } from './work.orderTeam';
import type { OpsStage, OrderPriority, Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import { features } from '../../config/features';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { orderSummariesFor } from '../Ai/features/orderSummary';
import { durationText, TICKET_NAME } from '../Ticket/ticket.constant';
import { dhakaDay, opsLeadsOf, opsTeamOf } from '../Ticket/ticket.owner';
import { extraTeamWhere, projectWhere, workScope } from './work.access';
import { canLeadTeam, dhakaToday } from './work.assign';
import { activeCountByUser, assignedToWhere, assigneesSelect, noAssigneeWhere, toRefs } from './work.assignees';
import { needsAttention, REASON_LABEL } from './work.attention';
import { BOARD_STAGES, boardTeamsOf, CLOSED_STAGES, deskFilterOf, deskTeamsOf, STAGE_LABEL, type DeskFilter } from './work.stage';
import { dueDateOf, isLateOrder, orderLate, type DueRow } from './work.late';
import { salesRequestWhere, salesTicketScope, ticketScope, type SalesTicketRow } from './work.tickets';
import { loadThreads, opsWaitingThreads, salesThreadScope, turnView } from './work.threads';
import { loadProject, NOT_FOUND } from './work.service';

// T-299 / ADR 0060 §6, C8, v4 UI wording 3.4, 3.5, 3.6, 3.14: the read side of the three work screens. Read-only.
//
//  Ops desk (GET /work/ops-desk): the four card counts, the New orders list, the team's open tickets and the members
//    with their load. Who: the teams of the board rule (`boardTeamsOf`: Lead, Head or Manager above, Super Admin, the
//    backup inside the away dates). The QC waiting list is GET /work/qc and the At risk list is GET
//    /work/needs-attention; their counts here use the same filters, so a card always equals its list.
//  My tasks (GET /work/my-tasks): the caller's assigned orders and helper projects, inside the project access rule.
//  Sales desk (GET /work/sales-desk): the Sales "My dashboard" (T-324) boxes with their lists. A member counts the
//    profiles they hold now, a Lead the teams they lead; always inside `projectListWhere` (`salesTicketScope`, T-330).
//    The request carries no team, profile or user filter: everything is worked out from the caller alone.
//  Work stage (GET /work/projects/:id/work-stage): the Project panel line; access is opening the project (404).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DHAKA = 6 * HOUR;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const DESK_NOT_ALLOWED = 'Only an Ops Lead can see the Ops desk.';
export const TASKS_NOT_ALLOWED = 'My tasks is for the Operation team.';
export const SALES_DESK_NOT_ALLOWED = 'Only Sales can see this.';

export const orderLabel = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;
const cents = (v: bigint | null): number | null => (v === null ? null : Number(v));
const minutesBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / MINUTE);
/** The same team rule as the board, QC and Needs attention lists. */
export const teamOrderWhere = (teams: string[]): Prisma.OrderWhereInput => ({
  OR: [{ deliveredByTeamId: { in: teams } }, { ...USES_PROJECT_TEAM, project: { teamId: { in: teams } } }],
});

/**
 * The Ops desk "New orders" list of these teams: on the board, nobody assigned. The dashboard's Operation
 * Unassigned box counts with the same filter (T-322).
 */
export const opsDeskNewOrderWhere = (teams: string[]): Prisma.OrderWhereInput => ({
  ...noAssigneeWhere,
  opsStage: { in: [...BOARD_STAGES] },
  ...teamOrderWhere(teams),
});

/**
 * ADR 0142 follow-up: the New orders of projects where one of these teams is an extra Operation team and none of them
 * is the order's own team. Shown on the desk marked as extra team, never counted in New orders or the dashboard's
 * Unassigned box (`opsDeskNewOrderWhere`), so an unassigned order is counted once, by its main team. An order whose
 * Delivered By names a team the portal does not have waits under "Needs a team" and is left out here too.
 */
export const extraTeamNewOrderWhere = (teams: string[]): Prisma.OrderWhereInput => ({
  ...noAssigneeWhere,
  opsStage: { in: [...BOARD_STAGES] },
  project: extraTeamWhere(teams),
  // Not the order's own team (spelled out rather than NOT teamOrderWhere: NOT over a null column never matches in SQL).
  OR: [
    { deliveredByTeamId: { not: null, notIn: teams } },
    { ...USES_PROJECT_TEAM, project: { OR: [{ teamId: null }, { teamId: { notIn: teams } }] } },
  ],
});

/**
 * The open Operation-side tickets of these teams, by the order's Delivered By team, else the project's team. Since
 * T-337 the Ops desk "Open tickets" list counts threads instead (`opsWaitingThreads`); the dashboard still reads this
 * rule for its open Escalations.
 */
export const opsDeskTicketWhere = (teams: string[]): Prisma.TicketWhereInput => ({
  status: 'OPEN',
  ownerSide: 'OPERATION',
  OR: [
    { order: { deliveredByTeamId: { in: teams } } },
    { order: { deliveredByTeamId: null }, project: { teamId: { in: teams } } },
    { orderId: null, project: { teamId: { in: teams } } },
  ],
});

/** "Due 10 Dec" (Asia/Dhaka). */
export const dueText = (d: Date) => {
  const x = new Date(d.getTime() + DHAKA);
  return `Due ${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]}`;
};
/** "Late by 2 d", "Late by 3 h". */
export const lateText = (minutes: number) => `Late by ${minutes >= 24 * 60 ? `${Math.floor(minutes / (24 * 60))} d` : durationText(minutes)}`;

/** The card's deadline words. Late follows the one rule (work.late.ts); otherwise the sheet deadline is named. */
const deadlineView = (o: DueRow | null, now: Date) => {
  const due = orderLate(o, now);
  if (due.late) {
    const late = Math.max(1, Math.round(due.lateMs / MINUTE));
    return { lateMinutes: late, deadlineText: lateText(late) };
  }
  const shown = o?.deadlineAt ?? due.deadlineAt;
  return { lateMinutes: null, deadlineText: shown ? dueText(shown) : null };
};

const riskOf = (o: DueRow, now: Date) => {
  const deadlineAt = dueDateOf(o);
  if (!deadlineAt) return null;
  if (isLateOrder(o, now)) return { code: 'LATE' as const, label: REASON_LABEL.LATE };
  if (dhakaDay(deadlineAt).getTime() === dhakaDay(now).getTime()) return { code: 'DEADLINE_TODAY' as const, label: REASON_LABEL.DEADLINE_TODAY };
  return null;
};

export const ticketBrief = (t: { id: string; type: string; ownerSide: string; openedAt: Date; dueAt: Date | null }, now: Date) => {
  const minutesLeft = t.dueAt ? minutesBetween(now, t.dueAt) : null;
  return {
    id: t.id,
    type: t.type,
    name: TICKET_NAME[t.type],
    ownerSide: t.ownerSide,
    openedAt: t.openedAt,
    ageMinutes: Math.max(0, minutesBetween(t.openedAt, now)),
    dueAt: t.dueAt,
    minutesLeft,
    late: minutesLeft !== null && minutesLeft < 0,
  };
};

// ───────────────────────── Ops desk ─────────────────────────

/** Whether GET /work/ops-desk lets the caller in (no team filter). Also the `canUseOpsDesk` flag on /auth/me/access. */
export const canUseOpsDesk = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => (await boardTeamsOf(actor, tree, now)).length > 0;

/** Whether GET /work/my-tasks lets the caller in. Also the `isOpsMember` flag on /auth/me/access. */
export const isOpsMember = (actor: Actor, tree: OrgTree) => {
  const scope = workScope(actor, tree);
  return Boolean(scope.userId) && scope.opsTeams.size > 0;
};

export const opsDesk = async (actor: Actor, tree: OrgTree, filter?: DeskFilter, now: Date = new Date()) => {
  const { teams, sales } = await deskTeamsOf(actor, tree, filter, now);
  if (teams.length === 0) throw new AppError(403, DESK_NOT_ALLOWED);
  const byTeam = teamOrderWhere(teams);
  // ADR 0142 follow-up: plus the projects where the caller's team is an extra team (marked `extraTeam`, not counted).
  // ADR 0147: every order list and count below keeps only orders of the Current KAM tab (or made in the portal).
  const newOrderWhere: Prisma.OrderWhereInput = { AND: [{ OR: [opsDeskNewOrderWhere(teams), extraTeamNewOrderWhere(teams)] }, sales, currentTabOrderWhere()] };
  const day = dhakaDay(now);
  const [newRows, qcCount, attention, threads, memberRows, standIn] = await Promise.all([
    prisma.order.findMany({
      where: newOrderWhere,
      orderBy: [{ deadlineAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      select: {
        id: true,
        projectId: true,
        orderNumber: true,
        orderKey: true,
        opsStage: true,
        startDate: true,
        deadlineAt: true,
        internalDeadlineAt: true,
        priority: true,
        valueCents: true,
        instructionUrl: true,
        deliveredByTeamId: true,
        deliveredBy: true,
        project: { select: { teamId: true, name: true, clientUserId: true, profileName: true, instructionUrl: true, extraTeams: { select: { teamId: true } } } },
      },
    }),
    prisma.order.count({ where: { opsStage: 'QC', AND: [sales, currentTabOrderWhere()], ...byTeam } }),
    needsAttention(actor, tree, filter, now),
    // T-337 / ADR 0070 §5-6: the threads waiting on Operation, the same count as the badge. QC waiting and the other
    // reminders have their own boxes and are never in it.
    opsWaitingThreads(teams),
    prisma.membership.findMany({
      where: { unitId: { in: teams }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
      select: { unitId: true, user: { select: { id: true, fullName: true } } },
    }),
    prisma.leadBackup.findMany({
      where: { backupUserId: actor.id, teamId: { in: teams }, awayFrom: { lte: day }, awayTo: { gte: day } },
      orderBy: { createdAt: 'desc' },
      select: { teamId: true, awayTo: true, lead: { select: { id: true, fullName: true } } },
    }),
  ]);

  // Team members with their load (one groupBy) and Off today (one query).
  const memberIds = [...new Set(memberRows.map((m) => m.user.id))];
  const [active, off, prev] = await Promise.all([
    // ADR 0155: each member of an order counts it.
    activeCountByUser(prisma, memberIds, { opsStage: { notIn: [...CLOSED_STAGES] }, AND: [currentTabOrderWhere()] }),
    memberIds.length ? prisma.opsOffDay.findMany({ where: { userId: { in: memberIds }, day: dhakaToday(now) }, select: { userId: true } }) : Promise.resolve([]),
    // "Assign to <last assignee>" for every new order at once (the batch form of work.assign's suggestionFor).
    newRows.length
      ? prisma.order.findMany({
          where: { projectId: { in: [...new Set(newRows.map((o) => o.projectId))] }, assigneeId: { not: null } },
          orderBy: [{ projectId: 'asc' }, { assignedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
          distinct: ['projectId'],
          select: { projectId: true, assigneeId: true, deliveredByTeamId: true },
        })
      : Promise.resolve([]),
  ]);
  const load = active;
  const offSet = new Set(off.map((o) => o.userId));
  const membersOf = new Map<string, Map<string, string>>();
  for (const m of memberRows) {
    const team = membersOf.get(m.unitId) ?? new Map<string, string>();
    team.set(m.user.id, m.user.fullName);
    membersOf.set(m.unitId, team);
  }
  const prevOf = new Map(prev.map((p) => [p.projectId, p]));

  // T-313: the AI summary, only for the Lead, the backup today and the Managers above, and only while AI is set up.
  const summaries = await orderSummariesFor(actor, tree, newRows.map((o) => ({ orderId: o.id, projectId: o.projectId, teamId: opsTeamOf({ order: o, project: o.project }) })), standIn.map((b) => b.teamId));
  const newOrders = newRows.map((o) => {
    const team = opsTeamOf({ order: o, project: o.project });
    // The order reached the desk only through an extra team of its project: the caller's first such team.
    const extraTeamId = team && teams.includes(team) ? null : (o.project.extraTeams.map((x) => x.teamId).find((t) => teams.includes(t)) ?? null);
    const last = prevOf.get(o.projectId);
    const lastTeam = last ? (last.deliveredByTeamId ?? o.project.teamId) : null;
    const name = last?.assigneeId && team && lastTeam === team ? membersOf.get(team)?.get(last.assigneeId) : undefined;
    return {
      orderId: o.id,
      projectId: o.projectId,
      orderNumber: orderLabel(o),
      client: o.project.clientUserId,
      projectName: o.project.name,
      profileName: o.project.profileName,
      teamId: team,
      stage: o.opsStage,
      startDate: o.startDate,
      deadlineAt: o.deadlineAt,
      internalDeadlineAt: o.internalDeadlineAt,
      priority: o.priority,
      valueCents: cents(o.valueCents),
      instructionUrl: o.instructionUrl ?? o.project.instructionUrl,
      risk: riskOf(o, now),
      suggestion: name && last?.assigneeId ? { userId: last.assigneeId, name, label: `Assign to ${name}` } : null,
      ...(summaries.has(o.id) ? { aiSummary: summaries.get(o.id) ?? null } : {}),
      ...(extraTeamId ? { extraTeam: true as const, extraTeamId } : {}),
    };
  });
  const mainNewOrders = newOrders.filter((o) => !o.extraTeam).length;

  const members = teams.map((team) => ({
    teamId: team,
    members: [...(membersOf.get(team) ?? new Map<string, string>()).entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([id, name]) => {
        const activeOrders = load.get(id) ?? 0;
        return { id, name, activeOrders, offToday: offSet.has(id), line: `${name} · ${activeOrders} active orders` };
      }),
  }));

  const seen = new Set<string>();
  const backupFor = standIn
    .filter((b) => (seen.has(b.teamId) ? false : (seen.add(b.teamId), true)))
    .map((b) => ({ teamId: b.teamId, leadId: b.lead.id, leadName: b.lead.fullName, until: b.awayTo }));

  return {
    teams,
    backupFor,
    // T-327: `late` is the Late rows of the Needs attention list. T-337: `waitingOnUs` = the threads waiting on
    // Operation for these teams (work.threads.ts), the same count as the Lead's badge. ADR 0091: no Open tickets list.
    counts: {
      // ADR 0142 follow-up: New orders (= Unassigned) counts the main team's rows only; extra-team rows are listed apart.
      newOrders: mainNewOrders,
      extraTeamNewOrders: newOrders.length - mainNewOrders,
      qcWaiting: qcCount,
      atRisk: attention.orders.length,
      late: attention.orders.filter((o) => o.reasons.some((r) => r.code === 'LATE')).length,
      waitingOnUs: threads.length,
    },
    lists: { qcWaiting: 'GET /work/qc', atRisk: 'GET /work/needs-attention' },
    newOrders,
    members,
  };
};

// ───────────────────────── My tasks ─────────────────────────

const PRIORITY_RANK: Record<OrderPriority, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

const taskOrderSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  priority: true,
  deadlineAt: true,
  internalDeadlineAt: true,
  progress: true,
  lastLogAt: true,
  tickets: { where: { status: 'OPEN' }, orderBy: { openedAt: 'asc' }, select: { id: true, type: true, ownerSide: true, openedAt: true, dueAt: true } },
} as const satisfies Prisma.OrderSelect;
type TaskOrder = Prisma.OrderGetPayload<{ select: typeof taskOrderSelect }>;

export const myTasks = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  if (!isOpsMember(actor, tree)) throw new AppError(403, TASKS_NOT_ALLOWED);
  const scope = workScope(actor, tree);
  const me = scope.userId!;
  const visible = projectWhere(scope);
  const projectSelect = { select: { name: true, clientUserId: true } } as const;
  const [assigned, helping] = await Promise.all([
    prisma.order.findMany({
      // ADR 0147: only orders of the Current KAM tab (or made in the portal).
      where: { opsStage: { notIn: [...CLOSED_STAGES] }, project: visible, AND: [assignedToWhere(me), currentTabOrderWhere()] },
      select: { ...taskOrderSelect, project: projectSelect },
    }),
    prisma.projectHelper.findMany({
      where: { userId: me, project: { AND: [visible, { NOT: { orders: { some: { AND: [assignedToWhere(me), { opsStage: { notIn: [...CLOSED_STAGES] } }] } } } }] } },
      select: { project: { select: { id: true, name: true, clientUserId: true, currentOrder: { select: taskOrderSelect } } } },
    }),
  ]);
  const today = dhakaDay(now).getTime();
  const row = (helper: boolean, project: { id: string; name: string; clientUserId: string }, o: TaskOrder | null) => {
    const noLogToday = !!o && o.opsStage === 'IN_PROGRESS' && (!o.lastLogAt || dhakaDay(o.lastLogAt).getTime() !== today);
    // T-337: Client update due rows are left out while FEATURE_CLIENT_UPDATES is off.
    const reminders = o ? o.tickets.filter((t) => features.clientUpdates || t.type !== 'CLIENT_UPDATE_DUE').map((t) => ticketBrief(t, now)) : [];
    return {
      projectId: project.id,
      projectName: project.name,
      client: project.clientUserId,
      orderId: o?.id ?? null,
      orderNumber: o ? orderLabel(o) : null,
      stage: (o?.opsStage ?? null) as OpsStage | null,
      stageLabel: o ? STAGE_LABEL[o.opsStage] : null,
      priority: o?.priority ?? null,
      deadlineAt: o?.deadlineAt ?? null,
      ...deadlineView(o, now),
      internalDeadlineAt: o?.internalDeadlineAt ?? null,
      progress: o?.progress ?? null,
      progressText: o?.progress != null ? `${o.progress}%` : null,
      helper,
      noLogToday,
      marks: [...(helper ? ['Helper'] : []), ...(noLogToday ? ['No log today'] : [])],
      openTickets: reminders.length,
      reminders,
    };
  };
  const tasks = [
    ...assigned.map((o) => row(false, { id: o.projectId, ...o.project }, o)),
    ...helping.map((h) => row(true, h.project, h.project.currentOrder)),
  ].sort(
    (a, b) =>
      (a.priority ? PRIORITY_RANK[a.priority] : 3) - (b.priority ? PRIORITY_RANK[b.priority] : 3) ||
      (a.deadlineAt?.getTime() ?? Infinity) - (b.deadlineAt?.getTime() ?? Infinity),
  );
  return { count: tasks.length, tasks };
};

// ───────────────────────── Sales desk Home ─────────────────────────

// T-330 / ADR 0069 §3: the Sales scope (who counts what) lives in work.tickets.ts with the Operation one, so the
// boxes, their lists and the sidebar badges read one function. Kept here by name for the callers of this file.
export { isSalesUser } from './work.tickets';

/**
 * The "Requests from Operation" list on these projects: open Sales-owned tickets that Operation raised (Request
 * info). Client update due and Request delivery have their own boxes. The dashboard's Sales Open tickets box no
 * longer uses it: it counts the threads waiting on Sales (work.threads.ts, ADR 0070 §6).
 */
export const salesDeskTicketWhere = salesRequestWhere;

/**
 * `teamId` narrows a Lead's answer to one of the Sales teams they lead (the team summary's Open tickets box); any
 * other id, a member's own team included, is refused. It can only narrow.
 */
export const salesDesk = async (actor: Actor, tree: OrgTree, now: Date = new Date(), teamId?: string) => {
  const s = await salesTicketScope(actor, tree, { teamId });
  if (!s) throw new AppError(403, SALES_DESK_NOT_ALLOWED);
  const project = s.project;
  const start = new Date(dhakaDay(now).getTime() - DHAKA);
  const end = new Date(start.getTime() + DAY);
  const meetings = await prisma.updateMeeting.findMany({
    where: { cancelledAt: null, scheduledAt: { gte: start, lt: end }, project },
    orderBy: { scheduledAt: 'asc' },
    select: { id: true, projectId: true, orderId: true, scheduledAt: true, note: true, link: true, project: { select: { name: true, clientUserId: true, profileName: true } } },
  });
  const view = (t: SalesTicketRow) => ({
    ...ticketBrief(t, now),
    projectId: t.projectId,
    orderId: t.orderId,
    itemId: t.itemId,
    orderNumber: t.order ? orderLabel(t.order) : null,
    client: t.project.clientUserId,
    projectName: t.project.name,
    profileName: t.project.profileName,
  });
  const lists = {
    requestsFromOps: s.requestsFromOps.map(view),
    clientUpdatesDue: s.clientUpdatesDue.map(view),
    meetingsToday: meetings.map((m) => ({
      id: m.id,
      projectId: m.projectId,
      orderId: m.orderId,
      scheduledAt: m.scheduledAt,
      note: m.note,
      link: m.link,
      client: m.project?.clientUserId ?? null,
      projectName: m.project?.name ?? null,
      profileName: m.project?.profileName ?? null,
    })),
    readyToDeliver: s.readyToDeliver.map(view),
    clientIssues: s.clientIssues.map(view),
  };
  return {
    lead: s.role === 'LEAD',
    heldProfileIds: s.heldProfileIds,
    counts: {
      requestsFromOps: lists.requestsFromOps.length,
      clientUpdatesDue: lists.clientUpdatesDue.length,
      meetingsToday: lists.meetingsToday.length,
      readyToDeliver: lists.readyToDeliver.length,
      clientIssues: lists.clientIssues.length,
    },
    ...lists,
  };
};

// ───────────────────────── Project panel: Work stage ─────────────────────────

export const workStage = async (actor: Actor, tree: OrgTree, projectId: string, now: Date = new Date()) => {
  const row = await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  const p = await prisma.project.findUniqueOrThrow({
    where: { id: projectId },
    select: {
      teamId: true,
      currentOrder: {
        select: {
          id: true,
          orderNumber: true,
          orderKey: true,
          opsStage: true,
          progress: true,
          deadlineAt: true,
          internalDeadlineAt: true,
          deliveredByTeamId: true,
          assignee: { select: { id: true, fullName: true } },
          assignees: assigneesSelect,
        },
      },
    },
  });
  const o = p.currentOrder;
  // T-333 / ADR 0070 §6: the header counts this thread inside the caller's one scope (work.threads.ts), so it agrees
  // with the badge, the dashboard and My tickets: 1 in the bucket the thread is in for the caller, else 0.
  const ops = await ticketScope(actor, tree, { projectId, now });
  let waitingOnUs = 0;
  let waitingOnSales = 0;
  if (ops) {
    waitingOnUs = ops.waitingOnUs;
    waitingOnSales = ops.waitingOnSales;
  } else {
    const s = await salesThreadScope(actor, tree);
    const t = s ? (await loadThreads(s, { projectId }))[0] : undefined;
    if (t?.group === 'WAITING_ON_ME') waitingOnSales = 1;
    if (t?.group === 'WAITING_ON_THEM') waitingOnUs = 1;
  }
  const turn = await turnView(actor, tree, row, now);
  // T-326: the header's Late line, the Lead of the order's team, and whether the caller may QC it.
  const due = orderLate(o, now);
  const teamId = o ? opsTeamOf({ order: o, project: p }) : null;
  const lead = teamId ? ((await opsLeadsOf(prisma, [teamId], now)).get(teamId) ?? null) : null;
  const canQc = !!o && !!teamId && actor.systemRole !== 'VIEWER' && (await canLeadTeam(actor, tree, teamId, now));
  const stage = o
    ? {
        orderId: o.id,
        orderNumber: orderLabel(o),
        stage: o.opsStage,
        stageLabel: STAGE_LABEL[o.opsStage],
        progress: o.progress,
        deadlineAt: o.deadlineAt,
        internalDeadlineAt: o.internalDeadlineAt,
        late: due.late,
        lateDays: due.late ? Math.max(1, Math.ceil(due.lateMs / DAY)) : 0,
        assignee: o.assignee ? { id: o.assignee.id, name: o.assignee.fullName } : null,
        assignees: toRefs(o.assignees),
        lead: lead ? { id: lead.id, name: lead.fullName } : null,
        line: o.assignees.length ? `${STAGE_LABEL[o.opsStage]} · ${o.progress ?? 0}% · ${toRefs(o.assignees).map((x) => x.name).join(', ')}` : `${STAGE_LABEL[o.opsStage]} · not assigned yet`,
      }
    : null;
  // A header count jumps to the thread's latest unanswered message (or the open Client issue).
  const jump = turn.clientIssue?.itemId ?? turn.latestItemId;
  return {
    projectId,
    workStage: stage,
    openTickets: waitingOnUs + waitingOnSales,
    waitingOnUs,
    waitingOnSales,
    orderId: o?.id ?? null,
    firstTicketItem: { waitingOnUs: waitingOnUs ? jump : null, waitingOnSales: waitingOnSales ? turn.latestItemId : null },
    turn,
    canQc,
    canSubmitQc: !!o && o.assignees.some((a) => a.userId === actor.id) && actor.systemRole !== 'VIEWER',
  };
};

// ───────────────────────── Route handlers ─────────────────────────

const idSchema = z.string().uuid();
const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** GET /work/ops-desk?teamId= */
export const opsDeskHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Ops desk', data: await opsDesk(actor, tree, deskFilterOf(req.query, DESK_NOT_ALLOWED)) });
});

/** GET /work/my-tasks */
export const myTasksHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'My tasks', data: await myTasks(actor, tree) });
});

/** GET /work/sales-desk */
export const salesDeskHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const team = typeof req.query.teamId === 'string' ? idSchema.safeParse(req.query.teamId) : null;
  if (team && !team.success) throw new AppError(403, SALES_DESK_NOT_ALLOWED);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sales desk', data: await salesDesk(actor, tree, new Date(), team?.data) });
});

/** GET /work/projects/:id/work-stage */
export const workStageHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, NOT_FOUND);
  sendResponse(res, { statusCode: 200, success: true, message: 'Work stage', data: await workStage(actor, tree, id.data) });
});
