import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { afterKey, decodeCursor, encodeCursor, phasedPage, type Cursor } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import { actingSide, projectWhere, workScope } from './work.access';
import { tabOf } from './work.constant';
import {
  eventSelect,
  eventView,
  itemFor,
  itemSelect,
  itemView,
  loadProject,
  markRead,
  projectHead,
  projectHeader,
  projectSelect,
  searchWhere,
  sidesOf,
  windowView,
  withJoinNames,
  type EventRow,
  type ItemRow,
} from './work.service';
import type { ChangesQuery, HistoryQuery, LogQuery, SearchQuery } from './work.validation';
import { eventGate, itemGate, seesHeld } from './work.qcgate';

// ADR 0041: the project history in pages of items, "changes since", the full log in pages and server search.
//
// Every item page carries the events of its items. Events with no visible item (project notes, events of
// cancelled items) go with the page whose time range holds them: from the page's oldest item up to the next
// newer item outside the page. The page that reaches the start carries every earlier one, so walking all
// pages gives every event exactly once.

export const HISTORY_PAGE = 20;
const AROUND = 10;
const MAX_CHANGES = 200;

export type HistoryWindow = {
  items: ItemRow[];
  events: EventRow[];
  hasOlder: boolean;
  olderCursor: string | null;
  hasNewer: boolean;
  newerCursor: string | null;
};

export type WindowMode = { latest: true } | { before: string } | { after: string } | { around: string };

const keyOf = (i: ItemRow) => encodeCursor({ p: 0, t: i.createdAt.toISOString(), id: i.id });
const itemCursor = (s: string): Cursor & { t: string } => {
  const c = decodeCursor(s);
  if (!c?.t) throw new AppError(400, 'Invalid cursor');
  return c as Cursor & { t: string };
};
const DESC: Prisma.WorkItemOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];
const ASC: Prisma.WorkItemOrderByWithRelationInput[] = [{ createdAt: 'asc' }, { id: 'asc' }];

const itemsOf = (projectId: string, orderId: string | undefined, where: Record<string, unknown>, orderBy: Prisma.WorkItemOrderByWithRelationInput[], take: number, sees: boolean) =>
  prisma.workItem.findMany({ where: { AND: [{ projectId, cancelledAt: null, ...(orderId ? { orderId } : {}) }, itemGate(sees), where as Prisma.WorkItemWhereInput] }, orderBy, take, select: itemSelect });
const olderThan = (c: Cursor | null) => afterKey('createdAt', 'desc', c);
const newerThan = (c: Cursor | null) => afterKey('createdAt', 'asc', c);

/**
 * `orderId` (T-272): only that order's items and events. `sees` (T-338 / ADR 0072): the reader sees items held for QC;
 * left out, they are left out (fails closed).
 */
export const historyWindow = async (projectId: string, mode: WindowMode, orderId?: string, sees = false): Promise<HistoryWindow> => {
  const items = (pid: string, where: Record<string, unknown>, orderBy: Prisma.WorkItemOrderByWithRelationInput[], take: number) => itemsOf(pid, orderId, where, orderBy, take, sees);
  let page: ItemRow[];
  let hasOlder: boolean;
  let hasNewer: boolean;
  let upper: Date | null; // createdAt of the next newer item outside the page

  if ('latest' in mode) {
    const got = await items(projectId, {}, DESC, HISTORY_PAGE + 1);
    hasOlder = got.length > HISTORY_PAGE;
    page = got.slice(0, HISTORY_PAGE).reverse();
    hasNewer = false;
    upper = null;
  } else if ('before' in mode) {
    const c = itemCursor(mode.before);
    const got = await items(projectId, olderThan(c), DESC, HISTORY_PAGE + 1);
    hasOlder = got.length > HISTORY_PAGE;
    page = got.slice(0, HISTORY_PAGE).reverse();
    hasNewer = true;
    upper = new Date(c.t);
  } else if ('after' in mode) {
    const c = itemCursor(mode.after);
    const got = await items(projectId, newerThan(c), ASC, HISTORY_PAGE + 1);
    hasNewer = got.length > HISTORY_PAGE;
    page = got.slice(0, HISTORY_PAGE);
    hasOlder = true;
    upper = hasNewer ? got[HISTORY_PAGE].createdAt : null;
  } else {
    const target = await prisma.workItem.findFirst({ where: { AND: [{ id: mode.around, projectId, cancelledAt: null, ...(orderId ? { orderId } : {}) }, itemGate(sees)] }, select: itemSelect });
    if (!target) throw new AppError(404, 'Item not found');
    const at: Cursor = { p: 0, t: target.createdAt.toISOString(), id: target.id };
    const [older, newer] = await Promise.all([items(projectId, olderThan(at), DESC, AROUND + 1), items(projectId, newerThan(at), ASC, AROUND + 1)]);
    hasOlder = older.length > AROUND;
    hasNewer = newer.length > AROUND;
    page = [...older.slice(0, AROUND).reverse(), target, ...newer.slice(0, AROUND)];
    upper = hasNewer ? newer[AROUND].createdAt : null;
  }

  const lower = hasOlder && page.length > 0 ? page[0].createdAt : null;
  const range: Prisma.DateTimeFilter = { ...(lower ? { gte: lower } : {}), ...(upper ? { lt: upper } : {}) };
  const loose: Prisma.WorkEventWhereInput = {
    AND: [{ OR: [{ itemId: null }, { item: { cancelledAt: { not: null } } }] }, ...(orderId ? [{ orderId }] : []), ...(lower || upper ? [{ createdAt: range }] : [])],
  };
  const events = await prisma.workEvent.findMany({
    where: { projectId, OR: [...(page.length ? [{ itemId: { in: page.map((i) => i.id) } }] : []), loose], AND: [eventGate(sees)] },
    orderBy: { id: 'asc' },
    take: 5000,
    select: eventSelect,
  });
  return {
    items: page,
    events,
    hasOlder,
    olderCursor: hasOlder && page.length ? keyOf(page[0]) : null,
    hasNewer,
    newerCursor: hasNewer && page.length ? keyOf(page[page.length - 1]) : null,
  };
};

const open = async (actor: Actor, tree: OrgTree, id: string) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, id, { noTeam: true });
  return { scope, p, side: actingSide(actor, scope, sidesOf(p)), sees: seesHeld(actor, scope, sidesOf(p)) };
};

/** GET /work/projects/:id/history: one page `before` or `after` a cursor, or `around` an item. */
export const history = async (actor: Actor, tree: OrgTree, id: string, q: HistoryQuery) => {
  const { scope, p, side, sees } = await open(actor, tree, id);
  const mode: WindowMode = q.around ? { around: q.around } : q.before ? { before: q.before } : q.after ? { after: q.after } : { latest: true };
  return windowView(actor, scope, p, side, await historyWindow(id, mode, q.orderId, sees));
};

/**
 * GET /work/projects/:id/changes: events after `sinceEventId` and the current state of every item they touch.
 * Only `read=1` (the person pressed Show) marks the project read, as opening it does.
 */
export const changes = async (actor: Actor, tree: OrgTree, id: string, q: ChangesQuery) => {
  const { scope, p, side, sees } = await open(actor, tree, id);
  const now = new Date();
  if (q.read) await markRead(actor, id, side, now);
  const found = await prisma.workEvent.findMany({
    where: { AND: [{ projectId: id, id: { gt: BigInt(q.sinceEventId) } }, eventGate(sees)] },
    orderBy: { id: 'asc' },
    take: MAX_CHANGES + 1,
    select: eventSelect,
  });
  const events = found.slice(0, MAX_CHANGES);
  const ids = [...new Set(events.map((e) => e.itemId).filter((x): x is string => !!x))];
  const [touched, header] = await Promise.all([
    ids.length ? prisma.workItem.findMany({ where: { AND: [{ id: { in: ids } }, itemGate(sees)] }, orderBy: ASC, select: { ...itemSelect, cancelledAt: true } }) : Promise.resolve([]),
    projectHeader(actor, scope, p, side, now),
  ]);
  const view = itemFor(actor, scope, p, side);
  return {
    ...header,
    syncedAt: now,
    lastEventId: events.length ? events[events.length - 1].id.toString() : q.sinceEventId,
    hasMore: found.length > MAX_CHANGES,
    items: await withJoinNames(touched.filter((i) => !i.cancelledAt).map(view)),
    removedItemIds: touched.filter((i) => i.cancelledAt).map((i) => i.id),
    events: events.map(eventView),
  };
};

/** GET /work/projects/:id/log: events newest first, 50 a page, with the items they quote. */
export const log = async (actor: Actor, tree: OrgTree, id: string, q: LogQuery) => {
  const { sees } = await open(actor, tree, id);
  const c = decodeCursor(q.cursor);
  if (c && !/^\d{1,19}$/.test(c.id)) throw new AppError(400, 'Invalid cursor');
  const found = await prisma.workEvent.findMany({
    where: { AND: [{ projectId: id, ...(c ? { id: { lt: BigInt(c.id) } } : {}) }, eventGate(sees)] },
    orderBy: { id: 'desc' },
    take: q.limit + 1,
    select: eventSelect,
  });
  const events = found.slice(0, q.limit);
  const ids = [...new Set(events.map((e) => e.itemId).filter((x): x is string => !!x))];
  const quoted = ids.length ? await prisma.workItem.findMany({ where: { AND: [{ id: { in: ids } }, itemGate(sees)] }, select: itemSelect }) : [];
  const last = events[events.length - 1];
  return {
    events: events.map(eventView),
    items: await withJoinNames(quoted.map(itemView)),
    nextCursor: found.length > q.limit && last ? encodeCursor({ p: 0, id: last.id.toString() }) : null,
  };
};

/**
 * GET /work/search: projects the caller sees, any tab. Matches that start with the text first, then the rest;
 * inside each, latest activity first, projects with no activity after (four cursor phases).
 */
export const search = async (actor: Actor, tree: OrgTree, q: SearchQuery) => {
  const scope = workScope(actor, tree);
  const starts: Prisma.ProjectWhereInput = {
    OR: (['orderNumber', 'name', 'clientUserId', 'profileName'] as const).map((f) => ({ [f]: { startsWith: q.q, mode: 'insensitive' } })),
  };
  const base: Prisma.ProjectWhereInput = { AND: [projectWhere(scope), searchWhere(q.q)] };
  const page = await phasedPage(
    4,
    decodeCursor(q.cursor),
    q.limit,
    (p, c, take) => {
      const active = p % 2 === 0;
      return prisma.project.findMany({
        where: {
          AND: [
            base,
            p < 2 ? starts : { NOT: starts },
            active ? { workActivityAt: { not: null } } : { workActivityAt: null },
            afterKey('workActivityAt', 'desc', active ? c : c && { ...c, t: null }) as Prisma.ProjectWhereInput,
          ],
        },
        orderBy: active ? [{ workActivityAt: 'desc' }, { id: 'desc' }] : [{ id: 'desc' }],
        take,
        select: projectSelect,
      });
    },
    (r) => ({ t: r.workActivityAt, id: r.id }),
  );
  return { rows: page.rows.map((p) => ({ ...projectHead(p), tab: tabOf(p.status) })), nextCursor: page.nextCursor };
};
