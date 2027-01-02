import { toSendCount as bdtToSendCount } from '../BdtUpdate/bdtUpdate.service';
import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { afterKey, decodeCursor, encodeCursor, phasedPage } from '../../lib/cursor';
import { historyWindow, type HistoryWindow } from './work.history';
import { holdingOf, namedProfilesWhere, notHeldError } from './work.holding';
import { prisma } from '../../lib/prisma';
import { LATE_MS, QUICK_PHRASE_ACTIONS, QUICK_PHRASES, TAB_STATUSES, type Tab } from './work.constant';
import {
  actingSide,
  adminActs,
  canChangeTeam,
  canKamFill,
  canMarkMaintenance,
  canSeeWorkProject,
  canTakeOver,
  otherSide,
  listScope,
  projectListWhere,
  projectTeamIds,
  projectWhere,
  sideOn,
  isManager,
  managedTeamIds,
  waitingOnMeWhere,
  workFilterWhere,
  workScope,
  type Side,
  type WorkScope,
  follows,
} from './work.access';
import { dhakaDay, opsTeamOf } from '../Ticket/ticket.owner';
import type { ListQuery, QueueQuery, TabCountQuery } from './work.validation';
import { salesHomeWhere, salesTicketScope, ticketScope } from './work.tickets';
import { itemGateFor, notHeldWhere, seesHeld } from './work.qcgate';
import { unreadByProject, unreadTotal } from './work.unread';
import { lockAtOf } from './work.archive';
import { canDeleteItem, canEditItem, editUntilOf } from './work.itemRules';
import { searchTerm } from '../../utils/searchTerm';
import { renderMentionTexts, withMentions, type MentionRef } from './work.mentions';

// ADR 0033: the read side of My Work: the Open queue, the project list by KAM tab, one project's history and
// the menu counts. Scope is applied in the query, so a project outside it is simply not found.

export const NOT_FOUND = 'Project not found';
const OPEN_ISSUE = ['OPEN', 'WIP', 'DISPUTE'] as const;

export const person = { select: { id: true, fullName: true } } as const;

export const projectSelect = {
  id: true,
  // ADR 0096: the old team's people who kept the thread after a team change.
  followers: { select: { userId: true } },
  orderNumber: true,
  name: true,
  totalValueCents: true,
  clientUserId: true,
  profileName: true,
  status: true,
  deadlineAt: true,
  teamId: true,
  workOpen: true,
  workActivityAt: true,
  team: { select: { name: true } },
  // ADR 0142: the Operation teams besides the main one, oldest first.
  extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true, team: { select: { name: true } } } },
  // ADR 0110: the notices after a post look up the profile's holder by it, so they need not read the project again.
  profileId: true,
  profile: { select: { salesTeamId: true, salesTeam: { select: { name: true } } } },
  // T-272: the current order's value, for the title in list rows.
  // The Delivered By team: the project's Operation team for opening and acting (as the My tickets board rule).
  currentOrder: { select: { valueCents: true, deliveredByTeamId: true, opsStage: true } },
} as const;
export type ProjectRow = Prisma.ProjectGetPayload<{ select: typeof projectSelect }>;

/**
 * The project's sides. The Operation side is the current order's Delivered By team, else the project's team: the
 * same rule My tickets and the board use, so a ticket listed for a team also opens for it.
 */
export const sidesOf = (p: ProjectRow) => ({
  teamId: opsTeamOf({ order: p.currentOrder, project: p }),
  salesTeamId: p.profile?.salesTeamId ?? null,
  followerIds: p.followers.map((f) => f.userId),
  extraTeamIds: p.extraTeams.map((t) => t.teamId),
});

/** ADR 0142: the project's Operation team names, main team first, as "Code Crafters + Team Astra". */
export const teamNamesOf = (p: { team?: { name: string } | null; extraTeams?: { team: { name: string } }[] }): string | null =>
  [p.team?.name, ...(p.extraTeams ?? []).map((t) => t.team.name)].filter(Boolean).join(' + ') || null;

export const projectHead = (p: ProjectRow) => ({
  id: p.id,
  orderNumber: p.orderNumber,
  name: p.name,
  amountMissing: p.totalValueCents === null,
  amountCents: p.totalValueCents === null ? null : Number(p.totalValueCents),
  // T-272: left out when the project has no current order; null when that order has no value yet.
  ...(p.currentOrder ? { orderValueCents: p.currentOrder.valueCents === null ? null : Number(p.currentOrder.valueCents) } : {}),
  noTeam: p.teamId === null,
  operationTeamId: p.teamId,
  clientName: p.clientUserId,
  profileName: p.profileName,
  status: p.status,
  dueAt: p.deadlineAt,
  operationTeam: teamNamesOf(p),
  salesTeam: p.profile?.salesTeam?.name ?? null,
});

export const searchWhere = (raw: string | undefined): Prisma.ProjectWhereInput => {
  const q = searchTerm(raw);
  return q
    ? {
        OR: [
          { orderNumber: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
          { clientUserId: { contains: q, mode: 'insensitive' } },
          { profileName: { contains: q, mode: 'insensitive' } },
          { orders: { some: { orderNumber: { contains: q, mode: 'insensitive' } } } },
        ],
      }
    : {};
};

export const itemSelect = {
  id: true,
  projectId: true,
  kind: true,
  fromSide: true,
  body: true,
  editedAt: true,
  readyToShare: true,
  updateType: true,
  status: true,
  statusChangedAt: true,
  firstOpenedAt: true,
  cancelledAt: true,
  orderId: true,
  progress: true,
  // T-338 / ADR 0072: the QC hold. Only readers who see held items ever get a PENDING or FAILED row.
  qcState: true,
  qcNote: true,
  qcAt: true,
  qcBy: person,
  createdAt: true,
  createdBy: person,
  owner: person,
  attachments: { select: { id: true, key: true, name: true, contentType: true, size: true }, orderBy: { createdAt: 'asc' as const } },
  // T-308 / ADR 0061: a Meeting item's card (time, link, who joins) comes from its meeting row, so a reschedule shows.
  meeting: { select: { id: true, scheduledAt: true, link: true, joinIds: true, cancelledAt: true } },
  // T-289: items sent before T-308 have no meeting row link; their card comes from the MEETING_SCHEDULED line.
  events: { where: { type: 'MEETING_SCHEDULED' as const }, select: { meta: true }, orderBy: { id: 'asc' as const }, take: 1 },
  // ADR 0153: the quoted message of a reply.
  replyTo: { select: { id: true, body: true, kind: true, cancelledAt: true, qcState: true, orderId: true, createdBy: person } },
} as const;
export type ItemRow = Prisma.WorkItemGetPayload<{ select: typeof itemSelect }>;

type MeetingMeta = { meetingId?: string; scheduledAt?: string; link?: string | null; joins?: string | null };
type Person = { id: string; fullName: string };
/** The card of a Meeting item. `people` is filled by withJoinNames; `joins` is the free text of a pre-T-308 item. */
export type MeetingCard = { id: string; scheduledAt: Date | string | null; link: string | null; cancelled: boolean; joinIds: string[]; people: Person[]; joins: string | null };
/** T-289 / T-308: the card of a Meeting item; null for any other kind. */
const meetingCard = (i: ItemRow): MeetingCard | null => {
  if (i.kind !== 'MEETING') return null;
  if (i.meeting) {
    const m = i.meeting;
    return { id: m.id, scheduledAt: m.scheduledAt, link: m.link, cancelled: m.cancelledAt !== null, joinIds: m.joinIds, people: [], joins: null };
  }
  const meta = i.events[0]?.meta as MeetingMeta | undefined;
  return meta?.meetingId ? { id: meta.meetingId, scheduledAt: meta.scheduledAt ?? null, link: meta.link ?? null, cancelled: false, joinIds: [], people: [], joins: meta.joins ?? null } : null;
};

/** T-308: fills the names of who joins on Meeting cards, with one query for the whole list. */
export const withJoinNames = async <T extends { meeting: MeetingCard | null; body?: string; orderId?: string | null; replyTo?: { body: string | null } | null }>(items: T[]): Promise<T[]> => {
  await mentionsOnViews(items);
  const ids = [...new Set(items.flatMap((i) => i.meeting?.joinIds ?? []))];
  if (ids.length === 0) return items;
  const rows = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const i of items) if (i.meeting) i.meeting.people = i.meeting.joinIds.map((id) => byId.get(id)).filter((x): x is Person => !!x);
  return items;
};

/** ADR 0159: the project of each item view, so `mentions` can be checked against the item's order list. */
const viewProject = new WeakMap<object, string>();
/** ADR 0159: the order of each reply quote, for its `mentions`. */
const quoteOrder = new WeakMap<object, string | null>();

/** ADR 0159: `mentions` on each thread item and `@Name` in its reply quote. */
const mentionsOnViews = async (items: { body?: string; orderId?: string | null; replyTo?: { body: string | null } | null }[]) => {
  const views = items.filter((i): i is typeof i & { body: string } => typeof i.body === 'string');
  const byProject = new Map<string, typeof views>();
  for (const v of views) {
    const pid = viewProject.get(v);
    if (!pid) continue;
    byProject.set(pid, [...(byProject.get(pid) ?? []), v]);
  }
  for (const [pid, list] of byProject) await withMentions(list.map((v) => Object.assign(v, { orderId: v.orderId ?? null })), pid);
  const quotes = items.map((i) => i.replyTo).filter((r): r is { body: string | null } => !!r && !!r.body?.includes('<@'));
  // The quote carries `mentions` like its message, then its text shows @Name.
  for (const i of items) {
    const pid = viewProject.get(i);
    const q = i.replyTo as ({ body: string | null; mentions?: MentionRef[] } | null | undefined);
    if (!pid || !q?.body?.includes('<@') || !quoteOrder.has(q)) continue;
    const [m] = await withMentions([{ body: q.body, orderId: quoteOrder.get(q) ?? null }], pid);
    q.mentions = m.mentions;
  }
  const rendered = await renderMentionTexts(quotes.map((q) => q.body));
  quotes.forEach((q, n) => (q.body = rendered[n]));
};

const tagged = <T extends object>(projectId: string, view: T): T => {
  viewProject.set(view, projectId);
  return view;
};

export const itemView = (i: ItemRow) => tagged(i.projectId, itemViewOf(i));

const itemViewOf = (i: ItemRow) => ({
  id: i.id,
  kind: i.kind,
  fromSide: i.fromSide,
  body: i.body,
  editedAt: i.editedAt,
  readyToShare: i.readyToShare,
  updateType: i.updateType,
  status: i.status,
  statusChangedAt: i.statusChangedAt,
  openedByReceiver: i.firstOpenedAt !== null,
  orderId: i.orderId,
  progress: i.progress,
  qcState: i.qcState,
  qcNote: i.qcNote,
  qcAt: i.qcAt,
  qcBy: i.qcBy,
  meeting: meetingCard(i),
  createdAt: i.createdAt,
  createdBy: i.createdBy,
  owner: i.owner,
  attachments: i.attachments,
  replyTo: replyQuote(i.replyTo),
  /** ADR 0159: the people the text names, with their current names; filled by withJoinNames. */
  mentions: [] as MentionRef[],
});

/**
 * ADR 0153: the quote on a reply. A message held for QC (PENDING or FAILED, which Sales never sees) or deleted shows
 * no text, so a reply never shows a reader something they could not open.
 */
const replyQuote = (r: ItemRow['replyTo']) => {
  if (!r) return null;
  const hidden = !!r.cancelledAt || r.qcState === 'PENDING' || r.qcState === 'FAILED';
  const quote = { id: r.id, author: r.createdBy.fullName, body: hidden ? null : r.body.slice(0, 300), mentions: [] as MentionRef[] };
  if (!hidden) quoteOrder.set(quote, r.orderId);
  return quote;
};

// ───────────────────────── Open queue ─────────────────────────

/**
 * ADR 0045: the waiting part of the Open tab, one row per project. A project is listed once, oldest waiting item
 * first (then project id), with how many items wait, the oldest and the latest of them. Paged on the project.
 */
export const queue = async (actor: Actor, tree: OrgTree, q: QueueQuery): Promise<Paged<QueueRow>> => {
  const scope = await listScope(prisma, actor, tree);
  // ADR 0038: only projects that are open (Close takes them out for both sides). T-279: only listed projects.
  const base: Prisma.WorkItemWhereInput = {
    AND: [waitingOnMeWhere(scope), itemGateFor(actor, scope), { project: { AND: [{ workOpen: true }, projectListWhere(scope), await workFilterWhere(prisma, scope, q), searchWhere(q.q), await unreadWhere(actor, q)] } }],
  };

  if (q.since) {
    // ADR 0041: projects whose waiting items changed since the client's newest time, plus every such project id so
    // it can drop rows that left.
    const since = new Date(q.since);
    const changedWhere: Prisma.WorkItemWhereInput = {
      OR: [{ createdAt: { gt: since } }, { statusChangedAt: { gt: since } }, { cancelledAt: { gt: since } }, { project: { workClosedAt: { gt: since } } }],
    };
    const changed = await prisma.workItem.findMany({
      where: { AND: [{ project: projectListWhere(scope) }, changedWhere] },
      distinct: ['projectId'],
      take: CHANGED_MAX,
      select: { projectId: true },
    });
    const ids = changed.map((c) => c.projectId);
    const groups = await prisma.workItem.groupBy({
      by: ['projectId'],
      where: { AND: [base, { projectId: { in: ids } }] },
      _min: { createdAt: true },
      orderBy: [{ _min: { createdAt: 'asc' } }, { projectId: 'asc' }],
      take: SINCE_MAX,
    });
    return { rows: await queueRows(actor, scope, base, groups.map((g) => g.projectId)), nextCursor: null, changedIds: ids };
  }

  const c = decodeCursor(q.cursor);
  if (c && !c.t) throw new AppError(400, 'Invalid cursor');
  const at = c?.t ? new Date(c.t) : null;
  const groups = await prisma.workItem.groupBy({
    by: ['projectId'],
    where: base,
    _min: { createdAt: true },
    ...(c && at
      ? { having: { OR: [{ createdAt: { _min: { gt: at } } }, { AND: [{ createdAt: { _min: { equals: at } } }, { projectId: { gt: c.id } }] }] } }
      : {}),
    orderBy: [{ _min: { createdAt: 'asc' } }, { projectId: 'asc' }],
    take: q.limit + 1,
  });
  const page = groups.slice(0, q.limit);
  const last = page[page.length - 1];
  const nextCursor = groups.length > q.limit && last?._min.createdAt ? encodeCursor({ p: 0, t: last._min.createdAt.toISOString(), id: last.projectId }) : null;
  return { rows: await queueRows(actor, scope, base, page.map((g) => g.projectId)), nextCursor };
};

const waitingItem = (i: { id: string; kind: string; fromSide: string; body: string; status: string | null; createdAt: Date; createdBy: { id: string; fullName: string } }) => ({
  id: i.id,
  kind: i.kind,
  fromSide: i.fromSide,
  body: i.body,
  status: i.status,
  createdAt: i.createdAt,
  createdBy: i.createdBy,
});

export type QueueRow = {
  id: string;
  project: ReturnType<typeof projectHead>;
  waitingCount: number;
  newCount: number;
  late: boolean;
  oldestWaiting: ReturnType<typeof waitingItem>;
  latestWaiting: ReturnType<typeof waitingItem>;
  canClose: boolean;
};

/** The rows of the given projects, in the given order: their waiting items folded into one row each. */
const queueRows = async (actor: Actor, scope: WorkScope, base: Prisma.WorkItemWhereInput, projectIds: string[]): Promise<QueueRow[]> => {
  if (projectIds.length === 0) return [];
  const items = await prisma.workItem.findMany({
    where: { AND: [base, { projectId: { in: projectIds } }] },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { ...itemSelect, project: { select: projectSelect } },
  });
  const byProject = new Map<string, typeof items>();
  for (const i of items) byProject.set(i.projectId, [...(byProject.get(i.projectId) ?? []), i]);
  const now = Date.now();
  return projectIds.flatMap((id) => {
    const list = byProject.get(id);
    if (!list?.length) return [];
    const oldest = list[0];
    const latest = list[list.length - 1];
    const fresh = list.filter((i) => i.status === 'NEW');
    return [
      {
        id,
        project: projectHead(oldest.project),
        waitingCount: list.length,
        newCount: fresh.length,
        late: fresh.some((i) => now - i.createdAt.getTime() > LATE_MS),
        oldestWaiting: waitingItem(oldest),
        latestWaiting: waitingItem(latest),
        canClose: actingSide(actor, scope, sidesOf(oldest.project)) !== null,
      },
    ];
  });
};

// ───────────────────────── Paging (ADR 0041) ─────────────────────────

export type Paged<R> = { rows: R[]; nextCursor: string | null; changedIds?: string[] };
const SINCE_MAX = 100;
const CHANGED_MAX = 500;

/**
 * Projects by latest activity, then id; projects with no activity last (phase 1), by id. `extra` narrows each phase.
 */
const pageProjects = (where: Prisma.ProjectWhereInput, q: { cursor?: string; limit: number }) =>
  phasedPage(
    2,
    decodeCursor(q.cursor),
    q.limit,
    (p, c, take) =>
      prisma.project.findMany({
        where: {
          AND: [where, p === 0 ? { workActivityAt: { not: null } } : { workActivityAt: null }, afterKey('workActivityAt', 'desc', p === 0 ? c : c && { ...c, t: null }) as Prisma.ProjectWhereInput],
        },
        orderBy: p === 0 ? [{ workActivityAt: 'desc' }, { id: 'desc' }] : [{ id: 'desc' }],
        take,
        select: projectSelect,
      }),
    (r) => ({ t: r.workActivityAt, id: r.id }),
  );

/** `since`: projects in `where` with activity (or a Close) after it, newest first; `changedIds` are all such projects in scope. */
const projectsSince = async (where: Prisma.ProjectWhereInput, scopeWhere: Prisma.ProjectWhereInput, sinceIso: string) => {
  const since = new Date(sinceIso);
  const changedWhere: Prisma.ProjectWhereInput = { OR: [{ workActivityAt: { gt: since } }, { workClosedAt: { gt: since } }] };
  const [rows, changed] = await Promise.all([
    prisma.project.findMany({ where: { AND: [where, changedWhere] }, orderBy: [{ workActivityAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }], take: SINCE_MAX, select: projectSelect }),
    prisma.project.findMany({ where: { AND: [scopeWhere, changedWhere] }, take: CHANGED_MAX, select: { id: true } }),
  ]);
  return { rows, nextCursor: null, changedIds: changed.map((c) => c.id) };
};

/**
 * ADR 0056: the Open tab is one list of every open project the caller sees, latest activity first, the same order
 * for both sides. Rows carry the new-activity dot (`unread`) and whether the caller may Close the project.
 */
export const openProjects = async (actor: Actor, tree: OrgTree, q: QueueQuery) => {
  const scope = await listScope(prisma, actor, tree);
  const where: Prisma.ProjectWhereInput = {
    AND: [{ workOpen: true }, projectListWhere(scope), await workFilterWhere(prisma, scope, q), searchWhere(q.q), await unreadWhere(actor, q)],
  };
  const page = q.since ? await projectsSince(where, projectListWhere(scope), q.since) : await pageProjects(where, q);
  const rows = await listRows(actor, scope, page.rows);
  const byId = new Map(page.rows.map((p) => [p.id, p]));
  return {
    ...page,
    rows: rows.map((r) => {
      const p = byId.get(r.id)!;
      return { ...r, activityAt: p.workActivityAt, canClose: actingSide(actor, scope, sidesOf(p)) !== null };
    }),
  };
};

// ───────────────────────── Project list ─────────────────────────

/**
 * ADR 0044: `unread=1`. Projects where someone else (or the KAM sync) did something after the caller last opened
 * them, or the caller never opened them: the same rule as the dot on a row, as a filter so paging stays right.
 */
const unreadWhere = async (actor: Actor, q: { unread?: boolean; muted?: boolean }): Promise<Prisma.ProjectWhereInput> => {
  const muted: Prisma.ProjectWhereInput = q.muted ? { mutes: { some: { userId: actor.id } } } : {};
  if (!q.unread) return muted;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT e."projectId" AS id
    FROM work_events e
    LEFT JOIN work_project_reads r ON r."projectId" = e."projectId" AND r."userId" = ${actor.id}::uuid
    WHERE (e."actorId" IS NULL OR e."actorId" <> ${actor.id}::uuid)
      AND (r."lastReadAt" IS NULL OR e."createdAt" > r."lastReadAt")`;
  return { AND: [muted, { id: { in: rows.map((r) => r.id) } }] };
};

export const listProjects = async (actor: Actor, tree: OrgTree, q: ListQuery) => {
  const scope = await listScope(prisma, actor, tree);
  const where = await listWhere(scope, q, q.tab, await unreadWhere(actor, q));
  const page = q.since ? await projectsSince(where, projectListWhere(scope, { noTeam: q.noTeam }), q.since) : await pageProjects(where, q);
  return { ...page, rows: await listRows(actor, scope, page.rows) };
};

const listWhere = async (scope: WorkScope, q: TabCountQuery, tab: Tab, unread: Prisma.ProjectWhereInput = {}): Promise<Prisma.ProjectWhereInput> => ({
  AND: [
    projectListWhere(scope, { noTeam: q.noTeam }),
    await workFilterWhere(prisma, scope, q),
    searchWhere(q.q),
    { status: { in: [...TAB_STATUSES[tab]] } },
    ...(q.noTeam ? [{ teamId: null }] : []),
    ...(q.missingAmount ? [{ totalValueCents: null }] : []),
    unread,
  ],
});

/**
 * ADR 0041: full totals per tab with the same filters as the lists. ADR 0056: `open` = the open (not Closed)
 * projects in scope, the same set for both sides; nothing about which side an item waits on.
 */
export const tabCounts = async (actor: Actor, tree: OrgTree, q: TabCountQuery) => {
  const scope = await listScope(prisma, actor, tree);
  const unread = await unreadWhere(actor, q);
  const narrow = await workFilterWhere(prisma, scope, q);
  const openWhere: Prisma.ProjectWhereInput = { AND: [{ workOpen: true }, projectListWhere(scope), narrow, searchWhere(q.q), unread] };
  const [open, wip, maintenance, delivered] = await Promise.all([
    prisma.project.count({ where: openWhere }),
    ...(['WIP', 'MAINTENANCE', 'DELIVERED'] as const).map(async (tab) => prisma.project.count({ where: await listWhere(scope, q, tab, unread) })),
  ]);
  return { open, wip, maintenance, delivered };
};

const listRows = async (actor: Actor, scope: WorkScope, projects: ProjectRow[]) => {
  const ids = projects.map((p) => p.id);
  if (ids.length === 0) return [];

  const [lastItems, newItems, reads, lastEvents] = await Promise.all([
    prisma.workItem.findMany({
      where: { AND: [{ projectId: { in: ids }, cancelledAt: null }, itemGateFor(actor, scope)] },
      orderBy: [{ projectId: 'asc' }, { createdAt: 'desc' }],
      distinct: ['projectId'],
      select: { projectId: true, kind: true, body: true, updateType: true, createdAt: true, createdBy: person },
    }),
    prisma.workItem.findMany({
      where: { AND: [{ projectId: { in: ids }, status: 'NEW', cancelledAt: null }, itemGateFor(actor, scope)] },
      select: { projectId: true, fromSide: true, createdAt: true },
    }),
    prisma.workProjectRead.findMany({ where: { userId: actor.id, projectId: { in: ids } }, select: { projectId: true, lastReadAt: true } }),
    // Latest event by someone else, for the unread dot.
    prisma.workEvent.findMany({
      where: { projectId: { in: ids }, OR: [{ actorId: null }, { actorId: { not: actor.id } }] },
      orderBy: [{ projectId: 'asc' }, { id: 'desc' }],
      distinct: ['projectId'],
      select: { projectId: true, createdAt: true },
    }),
  ]);
  const plainLast = await renderMentionTexts(lastItems.map((i) => i.body));
  lastItems.forEach((i, n) => (i.body = plainLast[n]));
  const last = new Map(lastItems.map((i) => [i.projectId, i]));
  const read = new Map(reads.map((r) => [r.projectId, r.lastReadAt]));
  const other = new Map(lastEvents.map((e) => [e.projectId, e.createdAt]));
  const now = Date.now();

  return projects.map((p) => {
    const side = sideOn(scope, sidesOf(p));
    const waiting = newItems.filter((i) => i.projectId === p.id && (side ? i.fromSide === otherSide(side) : true));
    const l = last.get(p.id);
    const seen = read.get(p.id);
    const otherAt = other.get(p.id);
    return {
      ...projectHead(p),
      lastLine: l ? { text: lineText(l.kind, l.body, l.updateType), byId: l.createdBy.id, byName: l.createdBy.fullName, at: l.createdAt } : null,
      newCount: waiting.length,
      late: waiting.some((i) => now - i.createdAt.getTime() > LATE_MS),
      unread: !!otherAt && (!seen || otherAt > seen),
    };
  });
};

/** ADR 0059: "Draft: " or "Delivery: " goes before a typed work update. */
const TYPE_PREFIX: Record<string, string> = { DRAFT: 'Draft: ', DELIVERY: 'Delivery: ' };

export const lineText = (kind: string, body: string, updateType = 'UPDATE'): string => {
  if (kind === 'CLIENT_WANTS_UPDATE') return 'Client wants update';
  if (kind === 'ASK_FEEDBACK' && !body.trim()) return 'Asked for feedback';
  if (kind === 'MEETING' && !body.trim()) return 'Meeting';
  return (TYPE_PREFIX[updateType] ?? '') + (body.split('\n')[0].slice(0, 140) || 'Sent files');
};

// ───────────────────────── One project ─────────────────────────

/** `noTeam`: an Operation manager may also open a project with no team (read-only; ADR 0035). */
export const loadProject = async (scope: WorkScope, id: string, opts: { noTeam?: boolean } = {}): Promise<ProjectRow> => {
  const p = await prisma.project.findFirst({ where: { AND: [{ id }, projectWhere(scope, opts)] }, select: projectSelect });
  // T-294 / T-334: the query above already applied the Operation assignee/helper link and the Sales member's hold
  // (projectWhere), so the row carries both.
  // Either Operation team counts: the project's own and its current order's Delivered By team (projectWhere).
  const seen = (s: ReturnType<typeof sidesOf>) => canSeeWorkProject(scope, { ...s, opsLinked: true, salesHeld: true }, opts);
  if (!p || !(seen(sidesOf(p)) || seen({ ...sidesOf(p), teamId: p.teamId }))) {
    throw (await notHeldError(scope, id)) ?? new AppError(404, NOT_FOUND);
  }
  return p;
};

/**
 * The project header and the latest page of its history (ADR 0041: 20 items with their events). Opening it
 * (without `peek`) marks the project read for the caller and, for the receiving side, marks its unopened items opened.
 */
export const getProject = async (actor: Actor, tree: OrgTree, id: string, opts: { peek?: boolean } = {}) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, id, { noTeam: true });
  const side = actingSide(actor, scope, sidesOf(p));
  const admin = adminActs(actor, scope, sidesOf(p));
  const now = new Date();
  // ADR 0121: a Super Admin looking in does not count as Sales having opened Operation's messages.
  if (!opts.peek) await markRead(actor, id, admin ? null : side, now);
  // Read the newest event id first: anything written after it comes back through /changes (the client dedupes).
  const lastEventId = await lastEventIdOf(id);
  const [archive, header, win, holding] = await Promise.all([prisma.threadArchive.findUnique({ where: { userId_projectId: { userId: actor.id, projectId: id } }, select: { projectId: true } }), projectHeader(actor, scope, p, side, now), historyWindow(id, { latest: true }, undefined, seesHeld(actor, scope, sidesOf(p))), holdingOf(actor, scope, id)]);
  // T-280: the held-by line (holder or nobody, and whether the caller may take over or take the profile).
  // ADR 0096: the caller kept this thread after a team change, so the ⋯ menu offers Leave thread.
  const canLeave = follows(scope, sidesOf(p));
  // ADR 0097 §12: the team's Lead sees who kept the thread and may remove them.
  const { canRemoveFollowers, followersOf } = await import('./work.follow');
  const canRemove = p.followers.length > 0 && canRemoveFollowers(actor, tree, projectTeamIds(sidesOf(p)));
  const followers = canRemove ? await followersOf(p.id) : [];
  // ADR 0085: the caller archived this thread for themselves (`archived` in the header is the read-only lock).
  return { ...header, archivedForMe: !!archive, holding, lastEventId, syncedAt: now, canLeave, canRemoveFollowers: canRemove, followers, ...(await windowView(actor, scope, p, side, win)) };
};

export const markRead = async (actor: Actor, id: string, side: Side | null, now: Date) => {
  await prisma.workProjectRead.upsert({
    where: { userId_projectId: { userId: actor.id, projectId: id } },
    create: { userId: actor.id, projectId: id, lastReadAt: now },
    update: { lastReadAt: now },
  });
  if (side) {
    await prisma.workItem.updateMany({
      // T-338: an item held for QC has not reached the receiving side, so opening the project does not open it.
      where: { projectId: id, fromSide: otherSide(side), firstOpenedAt: null, ...notHeldWhere },
      data: { firstOpenedAt: now, firstOpenedById: actor.id },
    });
  }
};

export const lastEventIdOf = async (projectId: string): Promise<string> =>
  (await prisma.workEvent.findFirst({ where: { projectId }, orderBy: { id: 'desc' }, select: { id: true } }))?.id.toString() ?? '0';

/** Everything on the project screen except the history. */
export const projectHeader = async (actor: Actor, scope: WorkScope, p: ProjectRow, side: Side | null, now: Date) => {
  const [issueOpen, meeting, lockAt] = await Promise.all([
    prisma.issueEntry.count({ where: { projectId: p.id, status: { in: [...OPEN_ISSUE] } } }),
    prisma.updateMeeting.findFirst({
      where: { projectId: p.id, cancelledAt: null, scheduledAt: { gte: now } },
      orderBy: { scheduledAt: 'asc' },
      select: { id: true, scheduledAt: true },
    }),
    lockAtOf(p),
  ]);
  // ADR 0078: read-only 14 days after delivery; `lockAt` is when that happens (or happened).
  const locked = lockAt !== null && lockAt.getTime() <= now.getTime();
  return {
    project: projectHead(p),
    mySide: side,
    // ADR 0121: a Super Admin on neither team: the composer offers both sides' kinds.
    adminActs: adminActs(actor, scope, sidesOf(p)),
    readOnly: side === null || locked,
    archived: locked,
    lockAt,
    canChangeTeam: canChangeTeam(actor, scope, sidesOf(p)),
    // ADR 0058: the "Sync from KAM" button.
    canKamFill: canKamFill(actor, scope, sidesOf(p)),
    // ADR 0090: "Mark as maintenance" in the More actions menu, only while Delivered.
    canMarkMaintenance: p.status === 'DELIVERED' && canMarkMaintenance(actor, scope, sidesOf(p)),
    // ADR 0038: in the Open tab, and whether this person may close it.
    open: p.workOpen,
    canClose: side !== null && p.workOpen,
    issueOpen: issueOpen > 0,
    nextMeeting: meeting,
  };
};

export const eventSelect = { id: true, itemId: true, type: true, meta: true, orderId: true, createdAt: true, actor: person } as const;
export type EventRow = Prisma.WorkEventGetPayload<{ select: typeof eventSelect }>;
export const eventView = (e: EventRow) => ({
  id: e.id.toString(),
  itemId: e.itemId,
  type: e.type,
  meta: e.meta,
  orderId: e.orderId,
  at: e.createdAt,
  // Every event written by a person stores the side they acted for (`meta.side`).
  actor: e.actor ? { ...e.actor, side: sideFromMeta(e.meta) } : null,
});

/** An item as the caller sees it on the project screen, with what they may do to it. */
export const itemFor = (actor: Actor, scope: WorkScope, p: ProjectRow, side: Side | null) => {
  const receivingTeam = (fromSide: Side) => (fromSide === 'SALES' ? p.teamId : (p.profile?.salesTeamId ?? null));
  return (i: ItemRow) => tagged(i.projectId, {
    ...itemView(i),
    mine: i.createdBy.id === actor.id,
    canSetStatus: !!side && i.status !== null && side !== i.fromSide && (!i.owner || i.owner.id === actor.id),
    canTakeOver: !!side && i.status !== null && side !== i.fromSide && !!i.owner && i.owner.id !== actor.id && canTakeOver(scope, receivingTeam(i.fromSide)),
    // ADR 0079 (amends T-326): the author edits and deletes their own message; a Daily log is edited for 15 minutes only.
    canCancel: !!side && canDeleteItem(actor.id, i),
    canEdit: !!side && canEditItem(actor.id, i),
    editUntil: i.createdBy.id === actor.id ? editUntilOf(i) : null,
  });
};

export const windowView = async (actor: Actor, scope: WorkScope, p: ProjectRow, side: Side | null, win: HistoryWindow) => ({
  items: await withJoinNames(win.items.map(itemFor(actor, scope, p, side))),
  events: win.events.map(eventView),
  hasOlder: win.hasOlder,
  olderCursor: win.olderCursor,
  hasNewer: win.hasNewer,
  newerCursor: win.newerCursor,
});

const sideFromMeta = (meta: Prisma.JsonValue): Side | null => {
  const v = meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>).side : null;
  return v === 'OPERATION' || v === 'SALES' ? v : null;
};

// ───────────────────────── Counts and phrases ─────────────────────────

/**
 * Main menu counts: (ADR 0059 point 8) the Open tab number, open projects this person can see, and (ADR 0043) upcoming meetings and issues changed by someone else
 * since the person last opened Meetings / Issues. Before the first visit they are the old totals.
 * ADR 0102 §19: the menu shows `openIssues` (the Open tab of the Issues page) and `meetingsToday` (still to come on this Asia/Dhaka day, not cancelled).
 * ADR 0102 §20: `unreadMessages` is the number on top of the Messages page, for every role.
 * T-325: `myTickets` (= `waitingOnUs`) and `waitingOnSales` are the one ticket count (work.tickets.ts); null for
 * someone outside Operation.
 * T-330 / ADR 0069 §3: `sales` is the Sales side of the same function (the My dashboard boxes); null for someone
 * outside Sales. A Sales person's My Work badge is `sales.requestsFromOps` and their Issues badge
 * `sales.clientIssues`. For someone on the Sales side only, the meetings count is limited to the same projects, so a
 * member who holds no profile sees 0 on every badge.
 */
export const counts = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  const scope = await listScope(prisma, actor, tree);
  const [tickets, sales] = await Promise.all([ticketScope(actor, tree), salesTicketScope(actor, tree)]);
  const visible: Prisma.ProjectWhereInput = sales && !tickets ? { AND: [projectWhere(scope), salesHomeWhere(scope)] } : projectWhere(scope);
  const seen = await prisma.user.findUnique({ where: { id: actor.id }, select: { meetingsSeenAt: true, issuesSeenAt: true } });
  const ms = seen?.meetingsSeenAt ?? null;
  const issueProjects = projectWhere(scope, { followers: false });
  const is = seen?.issuesSeenAt ?? null;
  const dayStart = new Date(dhakaDay(now).getTime() - 6 * 3_600_000);
  const [myWork, openIssues, meetingsToday, unread, meetings, issues, bdtToSend] = await Promise.all([
    // ADR 0059 point 8: the menu badge is the Open tab's number (open projects this person can see, no filters).
    // T-279: for a Sales member, only the projects of the profiles they hold now.
    prisma.project.count({ where: { AND: [{ workOpen: true }, projectListWhere(scope)] } }),
    prisma.issueEntry.count({ where: { status: { in: [...OPEN_ISSUE] }, project: issueProjects } }),
    prisma.updateMeeting.count({ where: { cancelledAt: null, scheduledAt: { gte: now, lt: new Date(dayStart.getTime() + 86_400_000) }, project: projectWhere(scope) } }),
    unreadByProject(actor, scope),
    prisma.updateMeeting.count({
      where: { cancelledAt: null, scheduledAt: { gte: new Date() }, project: visible, ...(ms ? { updatedAt: { gt: ms }, createdById: { not: actor.id } } : {}) },
    }),
    prisma.issueEntry.count({
      where: is
        ? {
            project: issueProjects,
            OR: [
              { createdAt: { gt: is }, createdById: { not: actor.id } },
              { statusChangedAt: { gt: is }, OR: [{ statusChangedById: null }, { statusChangedById: { not: actor.id } }] },
            ],
          }
        : { status: { in: [...OPEN_ISSUE] }, project: issueProjects },
    }),
    // ADR 0125: WIP BDT updates for the profiles this person holds (the BDT updates menu badge).
    bdtToSendCount(actor),
  ]);
  return {
    myWork,
    meetings,
    issues,
    openIssues,
    meetingsToday,
    unreadMessages: unreadTotal(unread),
    bdtToSend,
    // T-325 / ADR 0068 §3: the one ticket count. The Operation badge shows Waiting on us only.
    myTickets: tickets ? tickets.waitingOnUs : null,
    waitingOnUs: tickets ? tickets.waitingOnUs : null,
    waitingOnSales: tickets ? tickets.waitingOnSales : null,
    sales: sales
      ? {
          requestsFromOps: sales.requestsFromOps.length,
          clientUpdatesDue: sales.clientUpdatesDue.length,
          readyToDeliver: sales.readyToDeliver.length,
          clientIssues: sales.clientIssues.length,
        }
      : null,
  };
};

/**
 * The quick replies. `SALES` and `OPERATION` keep the plain texts; T-325 adds `actions`: per side, each phrase with
 * its index (the id POST /work/projects/:id/quick takes), action and the order stages where it shows.
 */
export const phrases = () => ({
  ...QUICK_PHRASES,
  actions: {
    SALES: QUICK_PHRASE_ACTIONS.SALES.map((p, index) => ({ index, ...p })),
    OPERATION: QUICK_PHRASE_ACTIONS.OPERATION.map((p, index) => ({ index, ...p })),
  },
});

/**
 * Who the caller is on My Work: the sides they act for, whether they are read-only, and the teams they may
 * filter by (managers: the teams they lead with more than one; Super Admin and Viewer: every team).
 */
export const me = async (actor: Actor, tree: OrgTree) => {
  const scope = workScope(actor, tree);
  const sides: Side[] = [];
  if (scope.opsTeams.size) sides.push('OPERATION');
  if (scope.salesTeams.size) sides.push('SALES');
  const manager = isManager(actor, tree);
  const teamIds = scope.all ? null : manager ? managedTeamIds(actor, tree) : [];

  const [teamRows, profileRows] = await Promise.all([
    teamIds === null || teamIds.length
      ? prisma.orgUnit.findMany({
          where: { type: 'TEAM', isActive: true, ...(teamIds ? { id: { in: teamIds } } : {}) },
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        })
      : [],
    scope.salesTeams.size
      ? prisma.profile.findMany({
          where: { isActive: true, ...namedProfilesWhere(scope) },
          orderBy: { name: 'asc' },
          select: { id: true, name: true, salesTeamId: true },
        })
      : [],
  ]);

  // ADR 0056 (ADR 0055 point 5): open projects per team and per profile, by group, not one query per team. The
  // field keeps its old name `waiting` so clients need no change.
  const teamIdList = teamRows.map((t) => t.id);
  const [byOps, bySales, byProfile] = await Promise.all([
    teamIdList.length ? prisma.project.groupBy({ by: ['teamId'], where: { workOpen: true, teamId: { in: teamIdList } }, _count: { _all: true } }) : [],
    teamIdList.length
      ? prisma.project.findMany({ where: { workOpen: true, profile: { salesTeamId: { in: teamIdList } } }, select: { profile: { select: { salesTeamId: true } } } })
      : [],
    profileRows.length
      ? prisma.project.groupBy({ by: ['profileId'], where: { workOpen: true, profileId: { in: profileRows.map((p) => p.id) } }, _count: { _all: true } })
      : [],
  ]);
  const tally = (keys: (string | null | undefined)[]) => {
    const m = new Map<string, number>();
    for (const k of keys) if (k) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const opsWaiting = new Map(byOps.flatMap((g) => (g.teamId ? [[g.teamId, g._count._all] as const] : [])));
  const salesWaiting = tally(bySales.map((p) => p.profile?.salesTeamId));
  const profileWaiting = new Map(byProfile.flatMap((g) => (g.profileId ? [[g.profileId, g._count._all] as const] : [])));

  // A team's side comes from its department.
  const salesIds = new Set<string>();
  for (const t of teamRows) if (departmentKindOf(tree, t.id) === 'SALES') salesIds.add(t.id);

  return {
    sides,
    readOnly: sides.length === 0 || actor.systemRole === 'VIEWER',
    isManager: manager,
    teams: teamRows.map((t) => {
      const side: Side = salesIds.has(t.id) ? 'SALES' : 'OPERATION';
      return { id: t.id, name: t.name, side, waiting: (side === 'SALES' ? salesWaiting : opsWaiting).get(t.id) ?? 0 };
    }),
    profiles: profileRows.map((p) => ({ id: p.id, name: p.name, teamId: p.salesTeamId, waiting: profileWaiting.get(p.id) ?? 0 })),
  };
};
