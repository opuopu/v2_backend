import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import { features } from '../../config/features';
import { TURN_TIMERS } from '../../config/turn';
import { prisma } from '../../lib/prisma';
import { LEAD_OWNED_TYPES, opsTeamOf, ownerOf, ownerSelect } from '../Ticket/ticket.owner';
import { actingSide, extraTeamWhere, listScope, projectWhere, workScope, type Side } from './work.access';
import { canLeadTeam } from './work.assign';
import { assignedToWhere, assigneesSelect, noAssigneeWhere } from './work.assignees';
import { orderLate } from './work.late';
import { boardTeamsOf } from './work.stage';
import { notHeldWhere } from './work.qcgate';
import type { ProjectRow } from './work.service';
import { renderMentionTexts } from './work.mentions';

// T-333 / ADR 0070 §6: the one count, by thread. Every reader of "Waiting on me" and "Waiting on them" comes here: the
// sidebar badge (GET /work/counts), the dashboard boxes (GET /work/my-desk, /work/sales-desk), the My tickets list
// (GET /work/my-tickets), the thread header (GET /work/projects/:id/work-stage) and the Live profiles board.
//
// Scope (ADR 0068, 0069, 0070 §10): only open projects.
//   Operation  MEMBER   projects with an order assigned to the caller that is not Done, inside the project rule.
//              LEAD     projects of the teams the caller leads or stands in for today (the board rule).
//              MANAGER  the same rule over every team under the caller's line (Super Admin: every team).
//   Sales      MEMBER   projects of the profiles the caller holds now.
//              LEAD     "Mine": the profiles of the led teams nobody holds now, plus the ones the caller holds.
//                       "Team" (team=1 or a teamId): every project of the led teams.
// The person a Sales wait belongs to is worked out here at read time from the open hold, never stored, so a shift
// change moves it by itself.
//
// Buckets:
//   Operation  WAITING_ON_ME the turn is on Operation, or a Client issue is open; WAITING_ON_THEM the turn is on Sales.
//   Sales      WAITING_ON_ME the turn is on Sales; WAITING_ON_THEM the turn is on Operation, or a Client issue is open.
// Reminders (Client update due, No daily log, ...) are never counted (ADR 0070 §5).
// ADR 0073: a thread the receiver marked Acknowledged or Done has no waiting side (ALL_CLEAR, in nobody's list); a
// cleared one also feeds the Clear tab for 24 h (`clearedSince`).

export type ThreadRole = 'MEMBER' | 'LEAD' | 'MANAGER';
export type ThreadGroup = 'WAITING_ON_ME' | 'WAITING_ON_THEM' | 'ALL_CLEAR';
export type ThreadScope = {
  side: Side;
  role: ThreadRole;
  /** The projects in scope (open projects only). */
  where: Prisma.ProjectWhereInput;
  /** The teams a Lead or Manager may narrow to (Operation teams, or the Sales teams they lead). */
  teams: string[];
  /** The open ticket rule of the same scope, for the reminders count. */
  reminderWhere: Prisma.TicketWhereInput;
};

const MEMBER_HIDDEN_REMINDERS = [...LEAD_OWNED_TYPES, 'ESCALATION'];
const OPS_REMINDERS = ['NO_DAILY_LOG', 'NEW_ORDER_UNASSIGNED', 'QC_WAITING', 'ESCALATION'] as const;

/** The board team rule on a project: the current order's Delivered By team, else the project's Operation team. */
export const opsTeamProjectWhere = (teams: string[]): Prisma.ProjectWhereInput => ({
  OR: [
    { currentOrder: { deliveredByTeamId: { in: teams } } },
    { currentOrder: { deliveredByTeamId: null }, teamId: { in: teams } },
    { currentOrderId: null, teamId: { in: teams } },
  ],
});

/** ADR 0142 follow-up: the board team rule, or one of these teams is an extra Operation team of the project. */
export const anyOpsTeamProjectWhere = (teams: string[]): Prisma.ProjectWhereInput => ({ OR: [opsTeamProjectWhere(teams), extraTeamWhere(teams)] });

/** ADR 0142 follow-up: every Operation team a thread counts for: its board team, then the project's extra teams. */
export const threadTeams = (t: Pick<ThreadProject, 'currentOrder' | 'teamId' | 'extraTeams'>): string[] => {
  const main = threadOpsTeam(t);
  return [...(main ? [main] : []), ...t.extraTeams.map((x) => x.teamId).filter((id) => id !== main)];
};

/**
 * The caller's Operation thread scope, or null for someone outside Operation. `teamId` narrows a Lead or Manager to
 * one of their teams (the caller checks it is theirs); `mine` narrows a Lead to their own orders and unassigned ones.
 */
/** ADR 0085: `all` is the My Work Projects list: every thread of the scope, closed, delivered or Done included. */
const openOnly = (all?: boolean): Prisma.ProjectWhereInput[] => (all ? [] : [{ workOpen: true }]);

export const opsThreadScope = async (actor: Actor, tree: OrgTree, opts: { now?: Date; teamId?: string; mine?: boolean; all?: boolean } = {}): Promise<ThreadScope | null> => {
  const now = opts.now ?? new Date();
  const teams = await boardTeamsOf(actor, tree, now);
  const scope = workScope(actor, tree);
  if (teams.length > 0) {
    const role: ThreadRole = actor.systemRole === 'SUPER_ADMIN' || scope.opsManagedTeams.size > 0 ? 'MANAGER' : 'LEAD';
    const narrow = opts.teamId ? [opts.teamId] : teams;
    // Mine: a Lead's own orders plus the unassigned ones; a Manager's own orders only (T-339, ADR 0074 self-assign).
    // Escalations are reminders, never threads, so nothing else is only the Manager's.
    const own: Prisma.ProjectWhereInput = { orders: { some: { AND: [assignedToWhere(actor.id), { opsStage: { not: 'DONE' } }] } } };
    const mine: Prisma.ProjectWhereInput[] = !opts.mine ? [] : role === 'LEAD' ? [{ OR: [own, { currentOrder: noAssigneeWhere }, { currentOrderId: null }] }] : [own];
    return {
      side: 'OPERATION',
      role,
      teams,
      // ADR 0096: plus the threads the person kept after a team change (not when narrowed to one team).
      where: {
        AND: [
          ...openOnly(opts.all),
          // ADR 0142 follow-up: a Lead of an extra team sees the project's thread as the main team's Lead does.
          opts.teamId ? { AND: [anyOpsTeamProjectWhere(narrow), ...mine] } : { OR: [{ AND: [anyOpsTeamProjectWhere(narrow), ...mine] }, { followers: { some: { userId: actor.id } } }] },
        ],
      },
      // Reminders stay with the ticket's owner team (New order not assigned: the main team; ticket routing is
      // ticket.owner.ts), so they are not widened to extra teams here.
      reminderWhere: {
        status: 'OPEN',
        type: { in: [...OPS_REMINDERS] },
        OR: [
          { order: { deliveredByTeamId: { in: narrow } } },
          { order: { deliveredByTeamId: null }, project: { teamId: { in: narrow } } },
          { orderId: null, project: { teamId: { in: narrow } } },
        ],
      },
    };
  }
  if (!scope.userId || scope.opsTeams.size === 0) return null;
  return {
    side: 'OPERATION',
    role: 'MEMBER',
    teams: [],
    // ADR 0085: the Projects list also holds the projects the member helps on (the My projects rule).
    where: {
      AND: [
        ...openOnly(opts.all),
        projectWhere(scope),
        // ADR 0096: a thread the member kept after a team change counts like their own.
        opts.all
          ? { OR: [{ orders: { some: assignedToWhere(scope.userId) } }, { helpers: { some: { userId: scope.userId } } }, { followers: { some: { userId: scope.userId! } } }] }
          : { OR: [{ orders: { some: { AND: [assignedToWhere(scope.userId), { opsStage: { not: 'DONE' } }] } } }, { followers: { some: { userId: scope.userId! } } }] },
      ],
    },
    reminderWhere: {
      status: 'OPEN',
      type: { in: OPS_REMINDERS.filter((t) => !MEMBER_HIDDEN_REMINDERS.includes(t)) },
      order: assignedToWhere(scope.userId),
      project: projectWhere(scope),
    },
  };
};

/** Whether the person is in a Sales team, or leads one. */
export const inSales = (actor: Actor, tree: OrgTree) => {
  const scope = workScope(actor, tree);
  return !!scope.userId && scope.salesTeams.size > 0;
};

/**
 * The caller's Sales thread scope, or null for someone outside Sales. A Lead reads "Mine" unless `team` is set or a
 * `teamId` names one of the teams they lead (the caller checks it is theirs).
 */
export const salesThreadScope = async (actor: Actor, tree: OrgTree, opts: { team?: boolean; teamId?: string; all?: boolean } = {}): Promise<ThreadScope | null> => {
  if (!inSales(actor, tree)) return null;
  const scope = await listScope(prisma, actor, tree);
  const led = [...scope.salesTeams].filter((t) => !scope.salesMemberTeams.has(t));
  const member = [...scope.salesMemberTeams];
  const role: ThreadRole = led.length > 0 ? 'LEAD' : 'MEMBER';
  const held: Prisma.ProjectWhereInput[] = member.length ? [{ profileId: { in: scope.held ?? [] }, profile: { salesTeamId: { in: member } } }] : [];
  let ledWhere: Prisma.ProjectWhereInput[] = [];
  if (opts.teamId) ledWhere = [{ profile: { salesTeamId: opts.teamId } }];
  else if (led.length && opts.team) ledWhere = [{ profile: { salesTeamId: { in: led } } }];
  else if (led.length) {
    // Mine: the led teams' profiles nobody else holds now (free ones, and the ones the Lead holds).
    ledWhere = [{ profile: { salesTeamId: { in: led }, holds: { none: { endedAt: null, userId: { not: actor.id } } } } }];
  }
  const or = opts.teamId ? ledWhere : [...ledWhere, ...held];
  const where: Prisma.ProjectWhereInput = { AND: [...openOnly(opts.all), projectWhere(scope), or.length ? { OR: or } : { id: { in: [] } }] };
  return {
    side: 'SALES',
    role,
    teams: led,
    where,
    // T-337: no Client update due reminders while FEATURE_CLIENT_UPDATES is off.
    reminderWhere: features.clientUpdates ? { status: 'OPEN', type: 'CLIENT_UPDATE_DUE', project: where } : { id: { in: [] } },
  };
};

// ───────────────────────── Loading the threads ─────────────────────────

export const threadSelect = {
  id: true,
  name: true,
  clientUserId: true,
  profileName: true,
  profileId: true,
  teamId: true,
  extraTeams: { select: { teamId: true } },
  workActivityAt: true,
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
  threadTurn: { select: { side: true, since: true, latestItemId: true, activityAt: true, clearedAt: true, clearedById: true, clearedHow: true } },
  tickets: {
    where: { status: 'OPEN', type: 'CLIENT_ISSUE' },
    orderBy: { openedAt: 'asc' },
    take: 1,
    select: { id: true, openedAt: true, itemId: true, orderId: true, item: { select: { body: true } } },
  },
} as const satisfies Prisma.ProjectSelect;
export type ThreadProject = Prisma.ProjectGetPayload<{ select: typeof threadSelect }>;
export type Thread = ThreadProject & { group: ThreadGroup; waitingSince: Date | null; lastActivityAt: Date };

export const groupOf = (side: Side, p: Pick<ThreadProject, 'threadTurn' | 'tickets'>): ThreadGroup => {
  const turn = p.threadTurn?.side ?? null;
  const issue = p.tickets.length > 0;
  if (side === 'OPERATION') return turn === 'OPERATION' || issue ? 'WAITING_ON_ME' : turn === 'SALES' ? 'WAITING_ON_THEM' : 'ALL_CLEAR';
  return turn === 'SALES' ? 'WAITING_ON_ME' : turn === 'OPERATION' || issue ? 'WAITING_ON_THEM' : 'ALL_CLEAR';
};

const GROUP_RANK: Record<ThreadGroup, number> = { WAITING_ON_ME: 0, WAITING_ON_THEM: 1, ALL_CLEAR: 2 };

/** ADR 0073: the Clear tab's threads, cleared since `since` and not waiting again. */
export const clearedWhere = (since: Date): Prisma.ProjectWhereInput => ({ threadTurn: { side: null, clearedHow: 'CLEARED', clearedAt: { gte: since } } });

/** Whether a loaded thread is in the Clear tab (cleared since `since`, waiting on nobody, or only on the other side). */
export const inClearTab = (t: Thread, since: Date) =>
  t.group !== 'WAITING_ON_ME' && !t.threadTurn?.side && t.threadTurn?.clearedHow === 'CLEARED' && !!t.threadTurn.clearedAt && t.threadTurn.clearedAt >= since;

/**
 * The threads of a scope, sorted: Waiting on me, then Waiting on them, then All clear, each latest activity first.
 * `waitingOnly` limits to the waiting groups (the counts and the dashboard need no All clear rows); `clearedSince` adds
 * the threads cleared since then back (the Clear tab).
 */
export const loadThreads = async (s: ThreadScope, opts: { projectId?: string; waitingOnly?: boolean; clearedSince?: Date; where?: Prisma.ProjectWhereInput } = {}): Promise<Thread[]> => {
  const waiting: Prisma.ProjectWhereInput[] = opts.waitingOnly
    ? [{ OR: [{ threadTurn: { side: { not: null } } }, { tickets: { some: { status: 'OPEN', type: 'CLIENT_ISSUE' } } }, ...(opts.clearedSince ? [clearedWhere(opts.clearedSince)] : [])] }]
    : [];
  const rows = await prisma.project.findMany({
    where: { AND: [s.where, ...(opts.projectId ? [{ id: opts.projectId }] : []), ...(opts.where ? [opts.where] : []), ...waiting] },
    select: threadSelect,
  });
  return rows
    .map((p) => {
      const group = groupOf(s.side, p);
      const issueAt = p.tickets[0]?.openedAt ?? null;
      const turnAt = p.threadTurn?.side ? p.threadTurn.since : null;
      const waitingSince = group === 'ALL_CLEAR' ? null : [turnAt, issueAt].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
      return { ...p, group, waitingSince, lastActivityAt: p.threadTurn?.activityAt ?? p.workActivityAt ?? new Date(0) };
    })
    .sort((a, b) => GROUP_RANK[a.group] - GROUP_RANK[b.group] || b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
};

export const countThreads = (threads: Thread[]) => {
  const waitingOnMe = threads.filter((t) => t.group === 'WAITING_ON_ME').length;
  const waitingOnThem = threads.filter((t) => t.group === 'WAITING_ON_THEM').length;
  return { waitingOnMe, waitingOnThem, all: threads.length };
};

/**
 * ADR 0094: the Operation Manager's team table and cards. Per Operation team, the open project threads whose turn is
 * on Operation (or with an open Client issue) and those whose turn is on Sales. A thread counts for the team of its
 * current order (Delivered By), else the project's team: the same rule as the Ops thread scope.
 */
export const opsWaitingByTeam = async (teams: string[]): Promise<Map<string, { waitingOnOps: number; waitingOnSales: number }>> => {
  const out = new Map(teams.map((t) => [t, { waitingOnOps: 0, waitingOnSales: 0 }]));
  if (teams.length === 0) return out;
  const s: ThreadScope = { side: 'OPERATION', role: 'MANAGER', teams, where: { AND: [...openOnly(), anyOpsTeamProjectWhere(teams)] }, reminderWhere: { id: { in: [] } } };
  // ADR 0142 follow-up (the dashboard rule): each team of the project counts the thread, main and extra.
  for (const t of await loadThreads(s, { waitingOnly: true })) {
    for (const team of threadTeams(t)) {
      const f = out.get(team);
      if (!f) continue;
      if (t.group === 'WAITING_ON_ME') f.waitingOnOps += 1;
      else if (t.group === 'WAITING_ON_THEM') f.waitingOnSales += 1;
    }
  }
  return out;
};

/**
 * The team summary's Sales "Open tickets" box: per Sales team, the ids of the open projects whose thread waits on
 * Sales, inside the caller's project rule. The same rule as the Team view of GET /work/my-tickets and of
 * GET /work/sales-desk?teamId= (`salesThreadScope` with a teamId), so the box equals the list and the badge.
 */
export const salesWaitingThreadsByTeam = async (actor: Actor, tree: OrgTree, teams: string[]): Promise<Map<string, string[]>> => {
  const out = new Map<string, string[]>(teams.map((t) => [t, []]));
  if (teams.length === 0) return out;
  const scope = await listScope(prisma, actor, tree);
  const s: ThreadScope = {
    side: 'SALES',
    role: 'LEAD',
    teams,
    where: { AND: [{ workOpen: true }, projectWhere(scope), { profile: { salesTeamId: { in: teams } } }] },
    reminderWhere: { id: { in: [] } },
  };
  const waiting = (await loadThreads(s, { waitingOnly: true })).filter((t) => t.group === 'WAITING_ON_ME');
  const profileIds = [...new Set(waiting.map((t) => t.profileId).filter((x): x is string => !!x))];
  const profiles = profileIds.length ? await prisma.profile.findMany({ where: { id: { in: profileIds } }, select: { id: true, salesTeamId: true } }) : [];
  const teamOf = new Map(profiles.map((p) => [p.id, p.salesTeamId]));
  for (const t of waiting) {
    const teamId = t.profileId ? teamOf.get(t.profileId) : null;
    if (teamId) out.get(teamId)?.push(t.id);
  }
  return out;
};

/**
 * T-337 / ADR 0070 §5-6: the Operation threads waiting on Operation of these teams (turn on Operation, or a Client
 * issue open), by the board team rule. The Ops desk "Open tickets" card and list and the dashboard's Operation Open
 * tickets box read it, so they equal the Lead's badge. QC waiting and the other reminders are never in it.
 */
export const opsWaitingThreads = async (teams: string[]): Promise<Thread[]> => {
  if (teams.length === 0) return [];
  // ADR 0142 follow-up: extra teams too, so the desk card still equals the Lead's badge (`opsThreadScope`).
  const s: ThreadScope = { side: 'OPERATION', role: 'LEAD', teams, where: { AND: [{ workOpen: true }, anyOpsTeamProjectWhere(teams)] }, reminderWhere: { id: { in: [] } } };
  return (await loadThreads(s, { waitingOnly: true })).filter((t) => t.group === 'WAITING_ON_ME');
};

/** The board team of a thread: the current order's Delivered By team, else the project's Operation team. */
export const threadOpsTeam = (t: Pick<ThreadProject, 'currentOrder' | 'teamId'>): string | null => t.currentOrder?.deliveredByTeamId ?? t.teamId ?? null;

// ───────────────────────── The Live profiles board (ADR 0071 §3) ─────────────────────────

export type SalesWaiting = { waiting: number; oldestWaitAt: Date | null };

/** Per profile: the open threads whose turn is on Sales, and when the oldest of them started waiting. */
export const salesWaitingByProfile = async (profileIds: string[]): Promise<Map<string, SalesWaiting>> => {
  const out = new Map<string, SalesWaiting>(profileIds.map((id) => [id, { waiting: 0, oldestWaitAt: null }]));
  if (profileIds.length === 0) return out;
  const rows = await prisma.threadTurn.findMany({
    where: { side: 'SALES', project: { workOpen: true, profileId: { in: profileIds } } },
    select: { since: true, project: { select: { profileId: true } } },
  });
  for (const r of rows) {
    const w = r.project.profileId ? out.get(r.project.profileId) : undefined;
    if (!w) continue;
    w.waiting += 1;
    if (r.since && (!w.oldestWaitAt || r.since < w.oldestWaitAt)) w.oldestWaitAt = r.since;
  }
  return out;
};

// ───────────────────────── The thread header (ADR 0070 §9) ─────────────────────────

const MINUTE = 60_000;
const PREVIEW_MAX = 80;
const SIDE_WORD: Record<Side, string> = { OPERATION: 'Ops', SALES: 'Sales' };

/** "6m", "2h", "3d". */
export const shortAge = (from: Date, now: Date): string => {
  const m = Math.max(0, Math.floor((now.getTime() - from.getTime()) / MINUTE));
  if (m < 60) return `${m}m`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / (24 * 60))}d`;
};

const firstLine = (text: string | null | undefined): string | null => {
  const l = (text ?? '').trim().split('\n')[0]?.trim();
  if (!l) return null;
  return l.length > PREVIEW_MAX ? `${l.slice(0, PREVIEW_MAX).trimEnd()}…` : l;
};

/** The turn of one thread for the header and the buttons, as the caller sees it. */
export const turnView = async (actor: Actor, tree: OrgTree, p: ProjectRow, now: Date = new Date()) => {
  const [turn, issue, lastIssue] = await Promise.all([
    prisma.threadTurn.findUnique({ where: { projectId: p.id } }),
    prisma.ticket.findFirst({
      where: { projectId: p.id, status: 'OPEN', type: 'CLIENT_ISSUE' },
      orderBy: { openedAt: 'asc' },
      select: { ...ownerSelect, openedAt: true, itemId: true, item: { select: { body: true } } },
    }),
    prisma.ticket.findFirst({
      where: { projectId: p.id, status: 'CLOSED', type: 'CLIENT_ISSUE', closedAt: { gte: new Date(now.getTime() - TURN_TIMERS.reopen.windowHours * 60 * MINUTE) } },
      orderBy: { closedAt: 'desc' },
      select: { id: true, closedAt: true },
    }),
  ]);
  const ids = [turn?.clearedById].filter((x): x is string => !!x);
  const [names, latest, marks] = await Promise.all([
    ids.length ? prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } }) : Promise.resolve([]),
    turn?.latestItemId ? prisma.workItem.findFirst({ where: { id: turn.latestItemId, ...notHeldWhere }, select: { body: true } }) : Promise.resolve(null),
    // 2026-12-14: the marks already put on the latest message, so a pressed button is not offered again.
    turn?.side && turn.latestItemId
      ? prisma.workEvent.findMany({ where: { projectId: p.id, itemId: turn.latestItemId, type: 'TURN_CLEARED' }, select: { meta: true } })
      : Promise.resolve([]),
  ]);
  const marked = [...new Set(marks.map((m) => (m.meta as { how?: string } | null)?.how).filter((h): h is string => !!h && h !== 'CLEARED'))];
  const nameOf = new Map(names.map((n) => [n.id, n.fullName]));
  const side = actor.systemRole === 'VIEWER' ? null : actingSide(actor, workScope(actor, tree), { teamId: opsTeamOf({ order: p.currentOrder, project: p }), extraTeamIds: p.extraTeams.map((t) => t.teamId), salesTeamId: p.profile?.salesTeamId ?? null, followerIds: p.followers.map((f) => f.userId) });
  const waitingOn = turn?.side ?? null;
  const [latestBody, issueBody] = await renderMentionTexts([latest?.body, issue?.item?.body]);
  const preview = firstLine(latestBody);
  const since = waitingOn ? (turn?.since ?? null) : null;
  let turnLine = 'All clear';
  if (waitingOn && since) {
    turnLine = `Waiting on ${SIDE_WORD[waitingOn]} · ${shortAge(since, now)}${preview ? ` — ${preview}` : ''}`;
  }
  const issueText = issue ? firstLine(issueBody) : null;
  const clientIssue = issue
    ? { ticketId: issue.id, itemId: issue.itemId, text: issueText, openedAt: issue.openedAt, ageMinutes: Math.max(0, Math.floor((now.getTime() - issue.openedAt.getTime()) / MINUTE)) }
    : null;
  let canResolveIssue = false;
  // ADR 0121: the Super Admin may resolve a client issue in any thread.
  if (issue && actor.systemRole === 'SUPER_ADMIN' && side) canResolveIssue = true;
  else if (issue && side === 'OPERATION') {
    const owner = await ownerOf(prisma, issue);
    canResolveIssue = owner.userIds.includes(actor.id) || (await canLeadTeam(actor, tree, opsTeamOf(issue), now));
  }
  const canAct = !!side && !!waitingOn && side === waitingOn;
  // ADR 0073: Clear works for either side, on a waiting thread or one the receiver marked.
  // ADR 0095 §6: Close only while the ticket is open (the thread waits on Operation or Sales), for either side.
  const canClear = !!side && !!waitingOn;
  return {
    side: waitingOn,
    since,
    ageMinutes: since ? Math.max(0, Math.floor((now.getTime() - since.getTime()) / MINUTE)) : null,
    preview,
    latestItemId: turn?.latestItemId ?? null,
    cleared: !waitingOn && turn?.clearedAt && turn.clearedHow ? { how: turn.clearedHow, byName: turn.clearedById ? (nameOf.get(turn.clearedById) ?? null) : null, at: turn.clearedAt } : null,
    clientIssue,
    line: issue ? `Client issue open · ${shortAge(issue.openedAt, now)}${issueText ? ` — ${issueText}` : ''}` : turnLine,
    turnLine,
    canAct,
    marked,
    canClear,
    canSendToClient: canAct && side === 'SALES',
    canResolveIssue,
    reopenable: !issue && side === 'SALES' && lastIssue?.closedAt ? { ticketId: lastIssue.id, closedAt: lastIssue.closedAt } : null,
  };
};
export type TurnView = Awaited<ReturnType<typeof turnView>>;

/** ADR 0068 §2 Late on a thread's current order. */
export const threadLate = (t: Pick<ThreadProject, 'currentOrder'>, now: Date) => orderLate(t.currentOrder, now);
