import { orderLate } from './work.late';
import type { Prisma, TicketType } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import type { Request } from 'express';
import { z } from 'zod';
import { features } from '../../config/features';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { LEAD_OWNED_TYPES, opsTeamOf } from '../Ticket/ticket.owner';
import { listScope, projectListWhere, projectWhere, workScope, type Side, type WorkScope } from './work.access';
import { boardTeamsOf, STAGE_LABEL } from './work.stage';
import { assignedToWhere, toRefs } from './work.assignees';
import { countThreads, loadThreads, opsThreadScope, salesThreadScope, type Thread, type ThreadScope } from './work.threads';
import { notHeldWhere } from './work.qcgate';
import { loadProject } from './work.service';
import { renderMentionTexts } from './work.mentions';
import { unpinChat } from '../Pin/pin.service';

// T-325 / ADR 0068 §3, T-333 / ADR 0070 §6: the one count. Since T-333 it counts threads, not tickets (work.threads.ts):
//
//   waitingOnUs     threads whose turn is on Operation, or with an open Client issue.
//   waitingOnSales  threads whose turn is on Sales.
//
// `ticketScopeOf` below is still the ticket rule of the same scope (used for reminders and old callers):
//   MEMBER   tickets on orders assigned to the caller, inside the project access rule. The Lead's own tickets (New
//            order not assigned, QC waiting) and escalations are left out: they wait on the Lead or the Manager.
//   LEAD     tickets on the teams the caller leads or stands in for today (the board rule, `boardTeamsOf`).
//   MANAGER  the same rule reaches every team under the caller's line (Head or Manager above, Super Admin).
//
// The sidebar badge (GET /work/counts), the My dashboard boxes and list (GET /work/my-desk), the My tickets list and
// the thread header (GET /work/projects/:id/work-stage, the thread only) all read this function, so they agree.

export type TicketScopeRole = 'MEMBER' | 'LEAD' | 'MANAGER';
export type TicketBucket = 'WAITING_ON_US' | 'WAITING_ON_SALES';

const MEMBER_HIDDEN = [...LEAD_OWNED_TYPES, 'ESCALATION'] as TicketType[];

/** The team rule of the board, QC and Ops desk lists, on a ticket. */
const teamTicketWhere = (teams: string[]): Prisma.TicketWhereInput => ({
  OR: [
    { order: { deliveredByTeamId: { in: teams } } },
    { order: { deliveredByTeamId: null }, project: { teamId: { in: teams } } },
    { orderId: null, project: { teamId: { in: teams } } },
    // ADR 0142 follow-up: on a project where the team is an extra team, the tickets about its members' work. New
    // order not assigned stays with the main team's Lead.
    { project: { extraTeams: { some: { teamId: { in: teams } } } }, order: { assignees: { some: { user: { memberships: { some: { unitId: { in: teams } } } } } } }, type: { not: 'NEW_ORDER_UNASSIGNED' } },
  ],
});

/** The caller's ticket scope, or null for someone outside Operation (Sales, Viewer, nobody). */
export const ticketScopeOf = async (
  actor: Actor,
  tree: OrgTree,
  now: Date = new Date(),
): Promise<{ role: TicketScopeRole; where: Prisma.TicketWhereInput; /** The teams of a Lead or Manager; empty for a Member. */ teams: string[] } | null> => {
  const teams = await boardTeamsOf(actor, tree, now);
  const scope = workScope(actor, tree);
  if (teams.length > 0) {
    const role: TicketScopeRole = actor.systemRole === 'SUPER_ADMIN' || scope.opsManagedTeams.size > 0 ? 'MANAGER' : 'LEAD';
    return { role, where: teamTicketWhere(teams), teams };
  }
  if (!scope.userId || scope.opsTeams.size === 0) return null;
  return {
    role: 'MEMBER',
    teams: [],
    where: {
      order: assignedToWhere(scope.userId),
      project: projectWhere(scope),
      NOT: { ownerSide: 'OPERATION', type: { in: MEMBER_HIDDEN } },
    },
  };
};

// T-333 / ADR 0070 §6: the buckets are counted by thread now (work.threads.ts). A row is one thread waiting on a
// side; its `type` is CLIENT_ISSUE when a Client issue is open on it, otherwise THREAD, and its `id` is the Client
// issue ticket or the project. Reminders (system tickets) are never rows here.

export type ScopeTicketRow = {
  id: string;
  type: TicketType | 'THREAD';
  ownerSide: Side;
  openedAt: Date;
  dueAt: Date | null;
  projectId: string;
  orderId: string | null;
  itemId: string | null;
  project: { name: string; clientUserId: string; profileName: string; teamId: string | null };
  order: { orderNumber: string | null; orderKey: string } | null;
  bucket: TicketBucket;
};

export type TicketScopeResult = {
  role: TicketScopeRole;
  waitingOnUs: number;
  waitingOnSales: number;
  rows: ScopeTicketRow[];
};

/** A waiting thread as a ticket-shaped row (the dashboard lists and the header read these). */
const threadRow = (t: Thread, bucket: TicketBucket, ownerSide: Side): ScopeTicketRow => {
  const issue = t.tickets[0];
  return {
    id: issue?.id ?? t.id,
    type: issue ? 'CLIENT_ISSUE' : 'THREAD',
    ownerSide,
    openedAt: t.waitingSince ?? t.lastActivityAt,
    dueAt: null,
    projectId: t.id,
    orderId: t.currentOrder?.id ?? issue?.orderId ?? null,
    itemId: (issue && !t.threadTurn?.side ? issue.itemId : (t.threadTurn?.latestItemId ?? issue?.itemId)) ?? null,
    project: { name: t.name, clientUserId: t.clientUserId, profileName: t.profileName, teamId: t.teamId },
    order: t.currentOrder ? { orderNumber: t.currentOrder.orderNumber, orderKey: t.currentOrder.orderKey } : null,
    bucket,
  };
};

/**
 * The caller's waiting threads in two buckets, oldest first. `projectId` narrows to one thread (the thread header).
 * Null for someone outside Operation.
 */
export const ticketScope = async (actor: Actor, tree: OrgTree, opts: { projectId?: string; orderId?: string; now?: Date } = {}): Promise<TicketScopeResult | null> => {
  const s = await opsThreadScope(actor, tree, { now: opts.now });
  if (!s) return null;
  let projectId = opts.projectId;
  if (!projectId && opts.orderId) projectId = (await prisma.order.findUnique({ where: { id: opts.orderId }, select: { projectId: true } }))?.projectId;
  const threads = await loadThreads(s, { projectId, waitingOnly: true });
  const rows = threads
    .filter((t) => t.group !== 'ALL_CLEAR')
    .map((t) => (t.group === 'WAITING_ON_ME' ? threadRow(t, 'WAITING_ON_US', 'OPERATION') : threadRow(t, 'WAITING_ON_SALES', 'SALES')))
    .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  const waitingOnUs = rows.filter((r) => r.bucket === 'WAITING_ON_US').length;
  return { role: s.role, waitingOnUs, waitingOnSales: rows.length - waitingOnUs, rows };
};

// ───────────────────────── Sales side (T-330 / ADR 0069 §3) ─────────────────────────
//
// The one Sales count. The Sales "My dashboard" boxes and lists (GET /work/sales-desk), the Sales sidebar badges
// (GET /work/counts: My Work = Requests from Operation, Issues = Client issues) and the team summary's Sales Open
// tickets box all read this scope, so a box, its list and its badge agree.
//
//   MEMBER   the projects of the profiles they hold now (ADR 0060). Holding nothing: nothing, so 0 everywhere.
//   LEAD     the projects of the Sales teams they lead (Head, Deputy, a manager above).
//
// T-333 / ADR 0070: Requests from Operation are the threads waiting on Sales that belong to the caller now (Sales
// "Waiting on me"; a Lead's own are the free profiles of their teams). Client update due reminders are their own
// list and never counted as waiting, and Request delivery is the Ready to deliver list.

/** Sales-owned ticket types that are not a request from Operation: each has its own box. */
export const NOT_OPS_REQUEST = ['CLIENT_UPDATE_DUE', 'REQUEST_DELIVERY'] as TicketType[];

/** Whether the person is in a Sales team, or leads one. Also the `canSeeSalesDesk` flag on /auth/me/access. */
export const isSalesUser = (actor: Actor, tree: OrgTree) => {
  const scope = workScope(actor, tree);
  return !!scope.userId && scope.salesTeams.size > 0;
};

/**
 * The projects the Sales side counts: inside `projectListWhere`, and a Lead's teams or the profiles a member holds
 * now. Needs a scope from `listScope` (holds loaded); without them a member sees nothing.
 */
export const salesHomeWhere = (scope: WorkScope): Prisma.ProjectWhereInput => {
  const led = [...scope.salesTeams].filter((t) => !scope.salesMemberTeams.has(t));
  const member = [...scope.salesMemberTeams];
  return {
    AND: [
      projectListWhere(scope),
      {
        OR: [
          { profile: { salesTeamId: { in: led } } },
          ...(member.length ? [{ profileId: { in: scope.held ?? [] }, profile: { salesTeamId: { in: member } } }] : []),
        ],
      },
    ],
  };
};

/** The Requests from Operation filter on these projects (also the team summary's Sales Open tickets box). */
export const salesRequestWhere = (project: Prisma.ProjectWhereInput): Prisma.TicketWhereInput => ({
  status: 'OPEN',
  ownerSide: 'SALES',
  type: { notIn: NOT_OPS_REQUEST },
  project,
});

export const SALES_SCOPE_NOT_ALLOWED = 'Only Sales can see this.';

const salesRowSelect = {
  id: true,
  type: true,
  ownerSide: true,
  openedAt: true,
  dueAt: true,
  projectId: true,
  orderId: true,
  itemId: true,
  project: { select: { name: true, clientUserId: true, profileName: true } },
  order: { select: { orderNumber: true, orderKey: true } },
} as const satisfies Prisma.TicketSelect;
export type SalesTicketRow = Omit<Prisma.TicketGetPayload<{ select: typeof salesRowSelect }>, 'type'> & { type: TicketType | 'THREAD' };

export type SalesScopeResult = {
  role: 'MEMBER' | 'LEAD';
  heldProfileIds: string[];
  /** The projects in scope (after the team filter), for the lists that are not tickets (meetings). */
  project: Prisma.ProjectWhereInput;
  /** T-333 / ADR 0070: the threads waiting on Sales that belong to the caller now (Sales "Waiting on me"). */
  requestsFromOps: SalesTicketRow[];
  clientUpdatesDue: SalesTicketRow[];
  readyToDeliver: SalesTicketRow[];
  /** Client issues Sales raised that Operation has not resolved yet (the ticket is Operation's, still open). */
  clientIssues: SalesTicketRow[];
};

/**
 * The caller's Sales lists, oldest first. Null for someone outside Sales. `teamId` narrows a Lead to one of the
 * Sales teams they lead (the Team view of that team); any other id, a member's own team included, is refused (403).
 * Without it a Lead's waiting threads are "Mine" (ADR 0070 §10): free profiles of the led teams and their own holds.
 */
export const salesTicketScope = async (actor: Actor, tree: OrgTree, opts: { teamId?: string } = {}): Promise<SalesScopeResult | null> => {
  if (!isSalesUser(actor, tree)) return null;
  const scope = await listScope(prisma, actor, tree);
  if (opts.teamId && (!scope.salesTeams.has(opts.teamId) || scope.salesMemberTeams.has(opts.teamId))) throw new AppError(403, SALES_SCOPE_NOT_ALLOWED);
  const home = salesHomeWhere(scope);
  const project: Prisma.ProjectWhereInput = opts.teamId ? { AND: [home, { profile: { salesTeamId: opts.teamId } }] } : home;
  const find = (where: Prisma.TicketWhereInput) => prisma.ticket.findMany({ where, orderBy: { openedAt: 'asc' }, select: salesRowSelect });
  const ts = await salesThreadScope(actor, tree, { teamId: opts.teamId });
  const [owned, issues, threads] = await Promise.all([
    find({ status: 'OPEN', ownerSide: 'SALES', project }),
    find({ status: 'OPEN', type: 'CLIENT_ISSUE', project }),
    ts ? loadThreads(ts, { waitingOnly: true }) : Promise.resolve([] as Thread[]),
  ]);
  const waiting: SalesTicketRow[] = threads
    .filter((t) => t.group === 'WAITING_ON_ME')
    .map((t) => {
      const r = threadRow(t, 'WAITING_ON_US', 'SALES');
      return { ...r, project: { name: r.project.name, clientUserId: r.project.clientUserId, profileName: r.project.profileName } };
    })
    .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  return {
    role: [...scope.salesTeams].some((t) => !scope.salesMemberTeams.has(t)) ? 'LEAD' : 'MEMBER',
    heldProfileIds: scope.held ?? [],
    project,
    requestsFromOps: waiting,
    // T-337: empty while FEATURE_CLIENT_UPDATES is off, so the box, its list and the badge all leave them out.
    clientUpdatesDue: features.clientUpdates ? owned.filter((t) => t.type === 'CLIENT_UPDATE_DUE') : [],
    readyToDeliver: owned.filter((t) => t.type === 'REQUEST_DELIVERY'),
    clientIssues: issues,
  };
};

// ───────────────────────── My tickets list (T-326, T-333) ─────────────────────────
//
// GET /work/my-tickets?filter=&teamId=&mine=1&team=1&q= : one row per project thread, for Operation and Sales alike
// (ADR 0070 §9, "One list").
//
//   Scope    the same functions as the badge (work.threads.ts). Nothing in the request widens it: `teamId` only
//            narrows a Lead or Manager to one of their own teams (403 for any other team, and for a Member); `mine`
//            narrows an Ops Lead to their own orders; `team` widens a Sales Lead from Mine to their teams.
//   Filters  ADR 0073: WAITING_ON_ME (default), the same count as the badge and the dashboard block. T-339 follow-up
//            (ADR 0073 §6): WAITING_ON_THEM, the threads whose turn is on the other side, oldest first (not in the badge).
//            ADR 0085: PROJECTS, every thread of the scope (closed, delivered and Done included) except the ones the
//            caller archived, latest activity first; ARCHIVED, the caller's archived threads. The Clear tab is gone.
//   Order    latest activity first.
//   Counts   one number per filter over the whole scope (before the search), so the chips agree with the badge.

export const TICKET_FILTERS = ['PROJECTS', 'WAITING_ON_ME', 'WAITING_ON_THEM', 'ARCHIVED'] as const;
export type TicketFilter = (typeof TICKET_FILTERS)[number];
export const TEAM_NOT_YOURS = 'You can only see the tickets of your own teams.';
export const NOT_OPERATION = 'My tickets is for the Operation and Sales teams.';

// ADR 0068 §2: the one Late rule lives in work.late.ts; kept here by name for the callers of this file.
export { orderLate } from './work.late';

const KIND_WORDS: Record<string, string> = {
  CLIENT_WANTS_UPDATE: 'Client wants update',
  ASK_FEEDBACK: 'Request info',
  MEETING: 'Meeting',
  REQUEST_DELIVERY: 'Request delivery',
  DAILY_LOG: 'Daily log',
};
const PREVIEW_MAX = 140;
const TICKETS_PAGE = 30;
const TICKETS_PAGE_MAX = 100;

export const myTickets = async (
  actor: Actor,
  tree: OrgTree,
  opts: { filter?: TicketFilter; teamId?: string; mine?: boolean; team?: boolean; q?: string; page?: number; limit?: number; now?: Date } = {},
) => {
  const now = opts.now ?? new Date();
  const filter: TicketFilter = opts.filter ?? 'WAITING_ON_ME';
  const ops = await opsThreadScope(actor, tree, { now });
  let s: ThreadScope | null = ops;
  let sAll: ThreadScope | null = null;
  if (ops) {
    if (opts.teamId && !ops.teams.includes(opts.teamId)) throw new AppError(403, TEAM_NOT_YOURS);
    s = await opsThreadScope(actor, tree, { now, teamId: opts.teamId, mine: opts.mine });
    sAll = await opsThreadScope(actor, tree, { now, teamId: opts.teamId, mine: opts.mine, all: true });
  } else {
    const sales = await salesThreadScope(actor, tree);
    if (!sales) throw new AppError(403, NOT_OPERATION);
    if (opts.teamId && !sales.teams.includes(opts.teamId)) throw new AppError(403, TEAM_NOT_YOURS);
    s = opts.teamId || opts.team ? await salesThreadScope(actor, tree, { team: opts.team, teamId: opts.teamId }) : sales;
    sAll = await salesThreadScope(actor, tree, { team: opts.team, teamId: opts.teamId, all: true });
  }
  if (!s || !sAll) throw new AppError(403, NOT_OPERATION);
  const mineArchived: Prisma.ProjectWhereInput = { archives: { some: { userId: actor.id } } };
  const notArchived: Prisma.ProjectWhereInput = { archives: { none: { userId: actor.id } } };
  const listAll = filter === 'PROJECTS' || filter === 'ARCHIVED';
  const [threads, listed, projectsCount, archivedCount, remindersToday] = await Promise.all([
    loadThreads(s, { waitingOnly: true }),
    listAll ? loadThreads(sAll, { where: filter === 'ARCHIVED' ? mineArchived : notArchived }) : Promise.resolve([] as Thread[]),
    prisma.project.count({ where: { AND: [sAll.where, notArchived] } }),
    prisma.project.count({ where: { AND: [sAll.where, mineArchived] } }),
    prisma.ticket.count({ where: s.reminderWhere }),
  ]);
  const c = countThreads(threads);
  const q = (opts.q ?? '').trim().toLowerCase();
  const matches = (t: Thread) => !q || [t.clientUserId, t.name, t.profileName].some((x) => (x ?? '').toLowerCase().includes(q));
  const them = threads.filter((t) => t.group === 'WAITING_ON_THEM').sort((a, b) => (a.waitingSince ?? a.lastActivityAt).getTime() - (b.waitingSince ?? b.lastActivityAt).getTime());
  const byActivity = (list: Thread[]) => [...list].sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
  const all = (listAll ? byActivity(listed) : filter === 'WAITING_ON_THEM' ? them : threads.filter((t) => t.group === 'WAITING_ON_ME')).filter(matches);
  const archivedIds = new Set(
    (await prisma.threadArchive.findMany({ where: { userId: actor.id, projectId: { in: all.map((t) => t.id) } }, select: { projectId: true } })).map((a) => a.projectId),
  );
  // ADR 0079: one page of rows; only this page pays for its last line, team names and cleared-by names.
  const limit = Math.min(Math.max(opts.limit ?? TICKETS_PAGE, 1), TICKETS_PAGE_MAX);
  const page = Math.max(opts.page ?? 1, 1);
  const shown = all.slice((page - 1) * limit, page * limit);

  const projectIds = shown.map((t) => t.id);
  const lastRows = projectIds.length
    ? await prisma.workItem.findMany({
        // T-338: a Sales reader never gets a message held for QC as the last line.
        where: { AND: [{ projectId: { in: projectIds }, cancelledAt: null }, ops ? {} : notHeldWhere] },
        orderBy: [{ projectId: 'asc' }, { createdAt: 'desc' }],
        distinct: ['projectId'],
        select: { projectId: true, kind: true, body: true, fromSide: true, createdAt: true, createdBy: { select: { id: true, fullName: true } } },
      })
    : [];
  const plainLast = await renderMentionTexts(lastRows.map((l) => l.body));
  lastRows.forEach((l, n) => (l.body = plainLast[n]));
  const lastOf = new Map(lastRows.map((l) => [l.projectId, l]));
  const teamIdOf = (t: Thread) => opsTeamOf({ order: t.currentOrder, project: t });
  const teamIds = [...new Set([...s.teams, ...shown.map(teamIdOf).filter((x): x is string => !!x)])];
  const nameOf = new Map((teamIds.length ? await prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]));
  const teamName = (id: string | null) => (id ? (nameOf.get(id) ?? null) : null);
  const other: Side = s.side === 'OPERATION' ? 'SALES' : 'OPERATION';
  const rows = shown.map((t) => {
    const l = lastOf.get(t.id);
    const text = l ? (l.body.trim().split('\n')[0] || KIND_WORDS[l.kind] || 'Message').slice(0, PREVIEW_MAX) : null;
    const issue = t.tickets[0] ?? null;
    const due = orderLate(t.currentOrder, now);
    const openedAt = t.waitingSince ?? t.lastActivityAt;
    const teamId = teamIdOf(t);
    const waitingOn: Side | null = t.group === 'WAITING_ON_ME' ? s.side : t.group === 'WAITING_ON_THEM' ? other : null;
    return {
      id: t.id,
      type: issue ? ('CLIENT_ISSUE' as const) : ('THREAD' as const),
      name: issue && t.group === 'WAITING_ON_ME' ? 'Client issue' : waitingOn === 'SALES' ? 'Waiting on Sales' : waitingOn === 'OPERATION' ? 'Waiting on Ops' : 'Project',
      archived: archivedIds.has(t.id),
      group: t.group,
      bucket: t.group === 'ALL_CLEAR' ? null : waitingOn === 'OPERATION' ? ('WAITING_ON_US' as const) : ('WAITING_ON_SALES' as const),
      waitingOn,
      openedAt,
      ageMinutes: Math.max(0, Math.floor((now.getTime() - openedAt.getTime()) / 60_000)),
      lastActivityAt: t.lastActivityAt,
      projectId: t.id,
      orderId: t.currentOrder?.id ?? null,
      itemId: t.threadTurn?.latestItemId ?? issue?.itemId ?? null,
      orderNumber: t.currentOrder ? (t.currentOrder.orderNumber ?? t.currentOrder.orderKey) : null,
      client: t.clientUserId,
      projectName: t.name,
      profileName: t.profileName,
      stage: t.currentOrder?.opsStage ?? null,
      stageLabel: t.currentOrder ? STAGE_LABEL[t.currentOrder.opsStage] : null,
      progress: t.currentOrder?.progress ?? null,
      deadlineAt: due.deadlineAt,
      late: due.late,
      assignee: t.currentOrder?.assignee ? { id: t.currentOrder.assignee.id, name: t.currentOrder.assignee.fullName } : null,
      assignees: t.currentOrder ? toRefs(t.currentOrder.assignees) : [],
      team: teamId ? { id: teamId, name: teamName(teamId) } : null,
      lastMessage: l && text ? { text, byId: l.createdBy.id, byName: l.createdBy.fullName, at: l.createdAt, fromSide: l.fromSide } : null,
      clientIssue: issue ? { ticketId: issue.id, text: (issue.item?.body ?? '').trim().split('\n')[0]?.slice(0, PREVIEW_MAX) ?? '', openedAt: issue.openedAt } : null,
      turn: {
        side: t.threadTurn?.side ?? null,
        since: t.threadTurn?.side ? t.threadTurn.since : null,
      },
    };
  });
  return {
    role: s.role,
    side: s.side,
    filter,
    counts: { projects: projectsCount, waitingOnMe: c.waitingOnMe, waitingOnThem: them.length, archived: archivedCount },
    // The team filter of a Lead or Manager with more than one team.
    teams: s.teams.map((id) => ({ id, name: teamName(id) ?? 'Team' })).sort((a, b) => a.name.localeCompare(b.name)),
    remindersToday,
    page,
    total: all.length,
    hasMore: page * limit < all.length,
    rows,
  };
};

const myTicketsQuerySchema = z.object({
  filter: z.enum(TICKET_FILTERS).optional(),
  teamId: z.string().uuid().optional(),
  mine: z.enum(['1']).optional(),
  team: z.enum(['1']).optional(),
  q: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  limit: z.coerce.number().int().min(1).max(TICKETS_PAGE_MAX).optional(),
});

/** GET /work/my-tickets?filter=&teamId=&mine=1&team=1&q=&page=&limit= */
export const myTicketsHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const q = myTicketsQuerySchema.safeParse(req.query);
  // A team id that is not an id is no team of the caller.
  if (!q.success) throw new AppError(q.error.issues.some((i) => i.path[0] === 'teamId') ? 403 : 400, q.error.issues.some((i) => i.path[0] === 'teamId') ? TEAM_NOT_YOURS : 'Pick one of the ticket filters');
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'My tickets',
    data: await myTickets(req.actor, req.orgTree, { filter: q.data.filter, teamId: q.data.teamId, mine: q.data.mine === '1', team: q.data.team === '1', q: q.data.q, page: q.data.page, limit: q.data.limit }),
  });
});

// ───────────────────────── Archive a thread (ADR 0085) ─────────────────────────
// PUT /work/projects/:id/archive and DELETE /work/projects/:id/archive: the caller moves a project's thread out of
// (or back into) their own Projects list. Only for a project the caller may open; it changes nothing for anyone else,
// and an archived thread that waits on the caller still shows in Waiting on me.

export const setThreadArchived = async (actor: Actor, tree: OrgTree, projectId: string, archived: boolean): Promise<{ archived: boolean }> => {
  await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  if (archived) {
    await prisma.threadArchive.upsert({ where: { userId_projectId: { userId: actor.id, projectId } }, create: { userId: actor.id, projectId }, update: {} });
    await unpinChat(prisma, actor.id, projectId);
  } else {
    await prisma.threadArchive.deleteMany({ where: { userId: actor.id, projectId } });
  }
  return { archived };
};

const archiveHandler = (archived: boolean) =>
  catchAsync(async (req: Request, res) => {
    if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) throw new AppError(404, 'Project not found');
    sendResponse(res, {
      statusCode: 200,
      success: true,
      message: archived ? 'Archived' : 'Moved back to Projects',
      data: await setThreadArchived(req.actor, req.orgTree, id.data, archived),
    });
  });

export const archiveThreadHandler = archiveHandler(true);
export const unarchiveThreadHandler = archiveHandler(false);
