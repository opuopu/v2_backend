import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { isWriter, sideOf, type UpdateSideName } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { operationSideIds } from '../../lib/operationSide';
import { prisma } from '../../lib/prisma';
import { salesTeamMemberIds } from '../../lib/salesTeam';
import { sanitizeRichText, stripTags } from '../../lib/sanitize';
import { ACTIVE, visible as visibleIssues } from '../Issue/issue.list';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { checkAttachment, getEntry, scope } from './updateSheet.service';
import { postUpdateToGroup } from './updateGroup';
import { plainText, type AnswerBody, type InboxQuery } from './updateSheet.validation';

// ADR 0026: an update is a thread that always waits on OPERATION, SALES or is DONE. Each move writes one
// UpdateActivity row; repeating your own last move changes nothing.

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Update sheet entry not found';
const RACED = 'Someone else just moved this update. Reload it.';
/** How long the person who marked an update sent may undo it. The screen offers Undo for five seconds. */
export const UNDO_WINDOW_MS = 30_000;

type WaitingOn = 'OPERATION' | 'SALES' | 'DONE';
type Move = 'answer' | 'sent' | 'needs-change' | 'cancel' | 'undo';
type ActivityType = 'ANSWERED' | 'MARKED_AS_SENT' | 'NEEDS_CHANGE' | 'CANCELLED' | 'SENT_UNDONE';

const ACTIVITY: Record<Move, ActivityType> = {
  answer: 'ANSWERED',
  sent: 'MARKED_AS_SENT',
  'needs-change': 'NEEDS_CHANGE',
  cancel: 'CANCELLED',
  undo: 'SENT_UNDONE',
};

const SIDE_LABEL: Record<UpdateSideName, string> = { OPERATION: 'Operation', SALES: 'Sales' };

const refSelect = {
  id: true,
  waitingOn: true,
  createdById: true,
  teamId: true,
  serviceLineId: true,
  profileId: true,
  updateTo: true,
  attachments: true,
  doneById: true,
  sentAt: true,
  reference: true,
  cancelledAt: true,
  clientName: true,
  orderNumber: true,
  profile: { select: { name: true } },
} as const;

type Ref = Prisma.UpdateSheetEntryGetPayload<{ select: typeof refSelect }>;
type Last = { type: string; actorId: string; createdAt: Date; meta: Prisma.JsonValue } | null;

const loadRef = async (actor: Actor, tree: OrgTree, id: string): Promise<Ref> => {
  const ref = await prisma.updateSheetEntry.findFirst({ where: { AND: [{ id }, scope(actor, tree)] }, select: refSelect });
  if (!ref) throw new AppError(404, NOT_FOUND);
  return ref;
};

const lastActivity = (entryId: string): Promise<Last> =>
  prisma.updateActivity.findFirst({
    where: { entryId },
    orderBy: { id: 'desc' },
    select: { type: true, actorId: true, createdAt: true, meta: true },
  });

/** True when the caller's own last move was this one and the update is still where that move left it. */
const isRepeat = (move: Move, ref: Ref, last: Last, actorId: string): boolean => {
  if (!last || last.type !== ACTIVITY[move] || last.actorId !== actorId) return false;
  switch (move) {
    case 'answer':
      return ref.waitingOn === 'SALES';
    case 'needs-change':
      return ref.waitingOn === 'OPERATION';
    case 'sent':
      return ref.waitingOn === 'DONE' && ref.cancelledAt === null;
    case 'cancel':
      return ref.waitingOn === 'DONE' && ref.cancelledAt !== null;
    case 'undo':
      return ref.waitingOn === 'SALES';
  }
};

/**
 * The move belongs to `side`: the update must be waiting on it, and a person with a fixed side must be on it.
 * With `reopens`, a done update is accepted too (ADR 0031: new text reopens the client's thread).
 */
const requireSide = (actor: Actor, tree: OrgTree, ref: Ref, side: UpdateSideName, reopens = false): void => {
  if (ref.waitingOn !== side && !(reopens && ref.waitingOn === 'DONE')) {
    throw new AppError(409, ref.waitingOn === 'DONE' ? 'This update is already done' : `This update is waiting on ${SIDE_LABEL[ref.waitingOn]}`);
  }
  const mine = sideOf(actor, tree);
  if (mine !== null && mine !== side) throw new AppError(409, `Only ${SIDE_LABEL[side]} can do this`);
};

type Plan = {
  data: Prisma.UpdateSheetEntryUncheckedUpdateManyInput;
  content?: string;
  meta?: Prisma.InputJsonValue;
  /** Logs this type instead of the move's own (a reopen). */
  type?: 'REOPENED';
};

/** ADR 0031: what reopening a done thread clears, so the new round starts clean. */
const reopenData = (actor: Actor, side: UpdateSideName): Prisma.UpdateSheetEntryUncheckedUpdateManyInput => ({
  raisedBySide: side,
  createdById: actor.id,
  cancelledAt: null,
  sentAt: null,
  doneById: null,
  reference: null,
  tlCheckedById: null,
  tlCheckedAt: null,
});

/** Runs one move: checks, a guarded write (so two people acting at once cannot both win), one log row, notify. */
const runMove = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  move: Move,
  plan: (ref: Ref, last: Last) => Plan,
) => {
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  const ref = await loadRef(actor, tree, id);
  const last = await lastActivity(id);
  if (isRepeat(move, ref, last, actor.id)) return getEntry(actor, tree, id);

  const { data, content, meta, type } = plan(ref, last);
  const next = data.waitingOn as WaitingOn;

  let activityId = BigInt(0);
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.updateSheetEntry.updateMany({ where: { id, waitingOn: ref.waitingOn }, data });
    if (count !== 1) throw new AppError(409, RACED);
    const logged = await tx.updateActivity.create({
      data: { entryId: id, type: type ?? ACTIVITY[move], actorId: actor.id, content: content ?? null, ...(meta ? { meta } : {}) },
      select: { id: true },
    });
    activityId = logged.id;
    // Only the side the update now waits on is told; a move back to your own side (undo) tells nobody.
    if (move !== 'answer' && move !== 'needs-change') return null;
    const recipients =
      next === 'SALES' ? await salesTeamMemberIds(tx, ref.profileId) : await operationSideIds(tx, tree, ref);
    const n = await notify(
      tx,
      recipients.filter((r) => r !== actor.id),
      NOTIFICATION_TYPE.UPDATE_WAITING,
      {
        updateSheetId: id,
        clientName: ref.clientName,
        orderNumber: ref.orderNumber,
        profileName: ref.profile.name,
        waitingOn: next,
        move,
        byId: actor.id,
      },
    );
    return n.publish;
  });
  if (publish) await publish();
  // ADR 0031: Operation's answer also goes into the order's project group as an ordinary message. Never throws.
  if (move === 'answer' && typeof data.message === 'string') {
    await postUpdateToGroup({ entryId: id, orderNumber: ref.orderNumber, authorId: actor.id, html: data.message, key: activityId.toString() });
  }
  return getEntry(actor, tree, id);
};

/** Operation writes the update for the client: back to Sales. */
export const answer = (actor: Actor, tree: OrgTree, id: string, body: AnswerBody) =>
  runMove(actor, tree, id, 'answer', (ref) => {
    requireSide(actor, tree, ref, 'OPERATION', true);
    const message = sanitizeRichText(body.message);
    if (!message) throw new AppError(400, 'Please write your message here');
    checkAttachment(actor, body.attachments, ref.attachments);
    const attachments = body.attachments ?? ref.attachments;
    if (ref.updateTo === 'DELIVERY' && !attachments) throw new AppError(400, 'Please add an attachment for a DELIVERY update');
    const reopen = ref.waitingOn === 'DONE';
    return {
      data: { waitingOn: 'SALES', message, attachments, editedAt: new Date(), ...(reopen ? reopenData(actor, 'OPERATION') : {}) },
      content: plainText(message).slice(0, 2500),
      ...(reopen ? { type: 'REOPENED' as const } : {}),
    };
  });

/** Sales sent it to the client. The reference is optional and the TL check is never needed. */
export const markSent = (actor: Actor, tree: OrgTree, id: string, reference: string | undefined) =>
  runMove(actor, tree, id, 'sent', (ref) => {
    requireSide(actor, tree, ref, 'SALES');
    const clean = reference ? stripTags(reference) : '';
    return {
      data: { waitingOn: 'DONE', doneById: actor.id, sentAt: new Date(), reference: clean || ref.reference },
      meta: { reference: clean || null, previousReference: ref.reference },
    };
  });

/** Sales sends it back to Operation with a one-line reason. */
export const needsChange = (actor: Actor, tree: OrgTree, id: string, reason: string) =>
  runMove(actor, tree, id, 'needs-change', (ref) => {
    requireSide(actor, tree, ref, 'SALES', true);
    const clean = stripTags(reason);
    if (!clean) throw new AppError(400, 'Say what needs to change');
    const reopen = ref.waitingOn === 'DONE';
    return {
      data: { waitingOn: 'OPERATION', ...(reopen ? reopenData(actor, 'SALES') : {}) },
      content: clean,
      ...(reopen ? { type: 'REOPENED' as const } : {}),
    };
  });

/** The person who raised it may cancel it while it is open. */
export const cancel = (actor: Actor, tree: OrgTree, id: string) =>
  runMove(actor, tree, id, 'cancel', (ref) => {
    if (ref.createdById !== actor.id) throw new AppError(403, 'Only the person who raised this update can cancel it');
    if (ref.waitingOn === 'DONE') throw new AppError(409, 'This update is already done');
    return { data: { waitingOn: 'DONE', cancelledAt: new Date() } };
  });

/** Reverses the caller's own Mark sent within the undo window. */
export const undo = (actor: Actor, tree: OrgTree, id: string) =>
  runMove(actor, tree, id, 'undo', (ref, last) => {
    const own =
      ref.waitingOn === 'DONE' &&
      ref.cancelledAt === null &&
      ref.doneById === actor.id &&
      last?.type === 'MARKED_AS_SENT' &&
      last.actorId === actor.id;
    if (!own) throw new AppError(409, 'There is no Mark sent of yours to undo');
    if (!ref.sentAt || Date.now() - ref.sentAt.getTime() > UNDO_WINDOW_MS) {
      throw new AppError(409, 'It is too late to undo this');
    }
    const meta = (last?.meta ?? {}) as { previousReference?: string | null };
    return {
      data: { waitingOn: 'SALES', doneById: null, sentAt: null, reference: meta.previousReference ?? null },
    };
  });

// ───────────────────────── Inbox ─────────────────────────

type Tab = InboxQuery['tab'];

/** Which waitingOn values a tab shows for this person; null means the tab holds no updates for them. */
const waitingFor = (side: UpdateSideName | null, tab: Tab): Prisma.UpdateSheetEntryWhereInput | null => {
  if (tab === 'done') return { waitingOn: 'DONE' };
  if (side === null) return tab === 'open' ? { waitingOn: { in: ['OPERATION', 'SALES'] } } : null;
  const other: UpdateSideName = side === 'SALES' ? 'OPERATION' : 'SALES';
  return { waitingOn: tab === 'open' ? side : other };
};

type Cursor = { t: Date; id: string };

const encodeCursor = (c: { createdAt: Date; id: string }) =>
  Buffer.from(`${c.createdAt.toISOString()}|${c.id}`).toString('base64url');

const decodeCursor = (raw: string | undefined): Cursor | null => {
  if (!raw) return null;
  const [iso, id] = Buffer.from(raw, 'base64url').toString().split('|');
  const t = new Date(iso ?? '');
  if (!id || Number.isNaN(t.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(400, 'Bad cursor');
  return { t, id };
};

const after = (c: Cursor | null, asc: boolean) =>
  c
    ? {
        OR: [
          { createdAt: asc ? { gt: c.t } : { lt: c.t } },
          { createdAt: c.t, id: asc ? { gt: c.id } : { lt: c.id } },
        ],
      }
    : {};

const updateItemSelect = {
  id: true,
  createdAt: true,
  clientName: true,
  orderNumber: true,
  message: true,
  updateTo: true,
  waitingOn: true,
  raisedBySide: true,
  cancelledAt: true,
  sentAt: true,
  profile: { select: { id: true, name: true } },
} as const;

const issueItemSelect = {
  id: true,
  createdAt: true,
  clientName: true,
  orderNumber: true,
  profileName: true,
  status: true,
  riskLevel: true,
  summary: true,
} as const;

/**
 * My Work queue: updates and open issues in the caller's scope. Open = waiting on my side, others = waiting on
 * the other side, done = finished. Issues appear only under Open. Open and others are oldest first; Done is
 * newest first. Scope is always applied in the query.
 */
export const inbox = async (actor: Actor, tree: OrgTree, q: InboxQuery) => {
  const side = sideOf(actor, tree);
  const entryScope = scope(actor, tree);
  const issueScope: Prisma.IssueEntryWhereInput = { AND: [visibleIssues(actor, tree), { status: { in: [...ACTIVE] } }] };
  const updatesIn = (tab: Tab): Prisma.UpdateSheetEntryWhereInput | null => {
    const w = waitingFor(side, tab);
    return w ? { AND: [entryScope, w] } : null;
  };

  const countUpdates = (tab: Tab) => {
    const w = updatesIn(tab);
    return w ? prisma.updateSheetEntry.count({ where: w }) : Promise.resolve(0);
  };
  const [updOpen, updOthers, updDone, issOpen] = await Promise.all([
    countUpdates('open'),
    countUpdates('others'),
    countUpdates('done'),
    prisma.issueEntry.count({ where: issueScope }),
  ]);
  const withIssues = q.kind !== 'update';
  const withUpdates = q.kind !== 'issue';
  const counts = {
    open: (withUpdates ? updOpen : 0) + (withIssues ? issOpen : 0),
    others: withUpdates ? updOthers : 0,
    done: withUpdates ? updDone : 0,
  };

  const asc = q.tab !== 'done';
  const dir = asc ? ('asc' as const) : ('desc' as const);
  const cursor = decodeCursor(q.cursor);
  const take = q.limit + 1;
  const updWhere = withUpdates ? updatesIn(q.tab) : null;
  const [updates, issues] = await Promise.all([
    updWhere
      ? prisma.updateSheetEntry.findMany({
          where: { AND: [updWhere, after(cursor, asc)] },
          select: updateItemSelect,
          orderBy: [{ createdAt: dir }, { id: dir }],
          take,
        })
      : Promise.resolve([]),
    withIssues && q.tab === 'open'
      ? prisma.issueEntry.findMany({
          where: { AND: [issueScope, after(cursor, asc)] },
          select: issueItemSelect,
          orderBy: [{ createdAt: dir }, { id: dir }],
          take,
        })
      : Promise.resolve([]),
  ]);

  const items = [
    ...updates.map((u) => ({
      kind: 'update' as const,
      id: u.id,
      createdAt: u.createdAt,
      clientName: u.clientName,
      orderNumber: u.orderNumber,
      profile: u.profile,
      updateTo: u.updateTo,
      waitingOn: u.waitingOn,
      raisedBySide: u.raisedBySide,
      cancelledAt: u.cancelledAt,
      sentAt: u.sentAt,
      preview: plainText(u.message).slice(0, 160),
    })),
    ...issues.map((i) => ({
      kind: 'issue' as const,
      id: i.id,
      createdAt: i.createdAt,
      clientName: i.clientName,
      orderNumber: i.orderNumber,
      profileName: i.profileName,
      status: i.status,
      riskLevel: i.riskLevel,
      preview: (i.summary ?? '').slice(0, 160),
    })),
  ].sort((a, b) => {
    const d = a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return asc ? d : -d;
  });

  const page = items.slice(0, q.limit);
  const nextCursor = items.length > q.limit ? encodeCursor(page[page.length - 1]) : null;
  return { items: page, nextCursor, counts, badge: updOpen + issOpen, side };
};
