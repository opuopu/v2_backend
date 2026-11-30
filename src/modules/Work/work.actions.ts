import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { parseKey } from '../File/file.service';
import { postSystemMessage } from '../Message/systemMessage';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { actingSide, canTakeOver, otherSide, SIDE_LABEL, workScope, type Side } from './work.access';
import { KIND_SIDE, MIN_TEXT, QUICK_PHRASES, REAL_KINDS, REQUEST_KINDS, UNDO_WINDOW_MS } from './work.constant';
import { eventSelect, eventView, getProject, itemFor, itemSelect, loadProject, NOT_FOUND, sidesOf, type ProjectRow } from './work.service';
import { announceWorkChange, sideTeamId, workNotice } from './work.notify';
import type { PostBody, StatusBody } from './work.validation';

// ADR 0033: posting and the status moves. Every change writes one WorkEvent carrying the actor's side, and
// bumps Project.workActivityAt. Status writes are guarded on the old status and owner, so two people tapping at
// once cannot both win.

const READ_ONLY = 'You can only view this project';
const RACED = 'Someone else just changed this. Refresh the project.';
const CHAT_MAX = 4000;
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

type Tx = Prisma.TransactionClient;
type EventInput = { projectId: string; itemId?: string; type: Prisma.WorkEventCreateInput['type']; actorId: string; side: Side | null; meta?: Record<string, unknown> };

export const logEvent = async (tx: Tx, e: EventInput, at: Date = new Date()) => {
  await tx.workEvent.create({
    data: {
      projectId: e.projectId,
      itemId: e.itemId ?? null,
      type: e.type,
      actorId: e.actorId,
      meta: { side: e.side, ...(e.meta ?? {}) } as Prisma.InputJsonValue,
      createdAt: at,
    },
  });
  await tx.project.update({ where: { id: e.projectId }, data: { workActivityAt: at } });
};

const requireSide = (actor: Actor, tree: OrgTree, p: ProjectRow): Side => {
  const side = actingSide(actor, workScope(actor, tree), sidesOf(p));
  if (!side) throw new AppError(403, READ_ONLY);
  return side;
};

const receivingTeamId = (p: ProjectRow, fromSide: Side): string | null => sideTeamId(p, otherSide(fromSide));

export const checkFiles = (actor: Actor, files: PostBody['attachments']) => {
  for (const f of files) {
    const key = parseKey(f.key);
    if (!key || key.purpose !== 'WORK_ATTACHMENT' || key.uploaderId !== actor.id) throw new AppError(400, 'The attachment is not a valid upload');
    if (!ALLOWED_TYPES.has(f.contentType)) throw new AppError(400, 'Only images and PDFs can be attached');
  }
};

/** Work updates still go to the project chat group as plain messages (ADR 0031, kept). Never throws. */
const postToGroup = async (projectId: string, authorId: string, itemId: string, text: string) => {
  try {
    const group = await prisma.conversation.findFirst({ where: { type: 'PROJECT', projectId }, select: { id: true } });
    const body = text.trim().slice(0, CHAT_MAX);
    if (!group || !body) return;
    await postSystemMessage({ conversationId: group.id, senderId: authorId, clientId: `work-${itemId}`, body, type: 'TEXT' });
  } catch (err) {
    console.error('Posting the work update in the group failed', itemId, (err as Error).message);
  }
};

// ───────────────────────── Open and closed (ADR 0038) ─────────────────────────

/**
 * Any message puts the project back in the Open tab. The note "Reopened by <name>'s message" is written only when
 * the project was closed before, and before the message itself, so the history reads in order.
 */
const reopenIfClosed = async (tx: Tx, projectId: string, actorId: string, side: Side, at: Date): Promise<boolean> => {
  const { count } = await tx.project.updateMany({ where: { id: projectId, workOpen: false }, data: { workOpen: true } });
  if (count !== 1) return false;
  const p = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { workClosedAt: true } });
  if (!p.workClosedAt) return true;
  const byName = (await tx.user.findUnique({ where: { id: actorId }, select: { fullName: true } }))?.fullName ?? null;
  await logEvent(tx, { projectId, type: 'REOPENED', actorId, side, meta: { byName } }, at);
  return true;
};

/** Anyone acting on either side closes it for both. No confirm, no undo; items and labels stay as they are. */
export const close = async (actor: Actor, tree: OrgTree, projectId: string) => {
  const p = await loadProject(workScope(actor, tree), projectId);
  const side = requireSide(actor, tree, p);
  const now = new Date();
  const closed = await prisma.$transaction(async (tx) => {
    const { count } = await tx.project.updateMany({ where: { id: projectId, workOpen: true }, data: { workOpen: false, workClosedAt: now } });
    if (count !== 1) return false;
    await logEvent(tx, { projectId, type: 'CLOSED', actorId: actor.id, side }, now);
    return true;
  });
  if (closed) await announceWorkChange(tree, p, actor.id);
  return getProject(actor, tree, projectId, { peek: true });
};

// ───────────────────────── Posting ─────────────────────────

/** `noticeType` replaces the usual notification (ADR 0040: a new maintenance project sends one notice, not two). */
export const post = async (actor: Actor, tree: OrgTree, projectId: string, body: PostBody, opts: { noticeType?: NotificationType } = {}) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId);
  const side = requireSide(actor, tree, p);
  if (KIND_SIDE[body.kind] !== side) throw new AppError(403, `Only ${SIDE_LABEL[KIND_SIDE[body.kind]]} can send this`);

  const isRequest = REQUEST_KINDS.includes(body.kind);
  const text = isRequest ? '' : stripTags(body.body).trim();
  const files = isRequest ? [] : body.attachments;
  if (!isRequest) {
    if (text.length < MIN_TEXT && files.length === 0) throw new AppError(400, 'Write at least 3 characters or attach a file');
    checkFiles(actor, files);
  }

  const now = new Date();
  let itemId = '';
  let reopened = false;
  const closedIds: string[] = [];
  const publish = await prisma.$transaction(async (tx) => {
    reopened = await reopenIfClosed(tx, projectId, actor.id, side, now);
    const item = await tx.workItem.create({
      data: {
        projectId,
        kind: body.kind,
        fromSide: side,
        body: text,
        readyToShare: body.kind === 'WORK_UPDATE' && body.readyToShare,
        status: 'NEW',
        createdById: actor.id,
        createdAt: now,
        attachments: { create: files.map((f) => ({ key: f.key, name: stripTags(f.name), contentType: f.contentType, size: f.size })) },
      },
      select: { id: true },
    });
    itemId = item.id;
    await logEvent(tx, { projectId, itemId, type: 'POSTED', actorId: actor.id, side }, now);

    // Rule 7: a real post closes every open one-tap request from the other side on this project.
    if (REAL_KINDS.includes(body.kind)) {
      const open = await tx.workItem.findMany({
        where: { projectId, fromSide: otherSide(side), kind: { in: [...REQUEST_KINDS] }, status: { in: ['NEW', 'ACKNOWLEDGED'] }, cancelledAt: null },
        select: { id: true, status: true, ownerId: true },
      });
      for (const r of open) {
        const { count } = await tx.workItem.updateMany({
          where: { id: r.id, status: r.status },
          data: { status: 'DONE', ownerId: actor.id, statusChangedAt: now },
        });
        if (count === 1) {
          closedIds.push(r.id);
          await logEvent(tx, {
            projectId,
            itemId: r.id,
            type: 'STATUS_CHANGED',
            actorId: actor.id,
            side,
            meta: { from: r.status, to: 'DONE', prevOwnerId: r.ownerId, auto: true },
          }, now);
        }
      }
    }
    const n = await workNotice(tx, tree, p, { type: opts.noticeType ?? NOTIFICATION_TYPE.WORK_ITEM_NEW, to: [otherSide(side)], fromSide: side, actorId: actor.id, itemId: item.id, popup: true, kind: body.kind, preview: body.body }, now);
    return n.publish;
  });
  await publish();
  // ADR 0056: a reopen changes the Open count for both sides; otherwise only the actor's own side needs the list update.
  await announceWorkChange(tree, p, actor.id, reopened ? undefined : [side]);
  if (body.kind === 'WORK_UPDATE') await postToGroup(projectId, actor.id, itemId, text);
  // ADR 0054: answer with what this post wrote (the item, the requests it closed, their events), not the project.
  const [rows, written] = await Promise.all([
    prisma.workItem.findMany({ where: { id: { in: [itemId, ...closedIds] } }, select: itemSelect }),
    // POSTED, one STATUS_CHANGED per closed request and maybe REOPENED: the newest events, so the backward index scan stops early.
    prisma.workEvent.findMany({
      where: { projectId, actorId: actor.id, createdAt: now },
      orderBy: { id: 'desc' },
      take: closedIds.length + 2,
      select: eventSelect,
    }),
  ]);
  return { itemId, reopened, items: rows.map(itemFor(actor, scope, p, side)), events: written.reverse().map(eventView) };
};

/** One fixed phrase to the other team. No status and no badge; an in-app notification only (ADR 0037). */
export const quick = async (actor: Actor, tree: OrgTree, projectId: string, phrase: number) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId);
  const side = requireSide(actor, tree, p);
  const text = QUICK_PHRASES[side][phrase];
  if (!text) throw new AppError(400, 'Pick one of the quick updates');
  const now = new Date();
  const { itemId, publish, reopened } = await prisma.$transaction(async (tx) => {
    const reopened = await reopenIfClosed(tx, projectId, actor.id, side, now);
    const item = await tx.workItem.create({
      data: { projectId, kind: 'QUICK_UPDATE', fromSide: side, body: text, createdById: actor.id, createdAt: now },
      select: { id: true },
    });
    await logEvent(tx, { projectId, itemId: item.id, type: 'POSTED', actorId: actor.id, side }, now);
    const n = await workNotice(tx, tree, p, { type: NOTIFICATION_TYPE.WORK_QUICK_UPDATE, to: [otherSide(side)], fromSide: side, actorId: actor.id, itemId: item.id, popup: false, kind: 'QUICK_UPDATE', phrase: text }, now);
    return { itemId: item.id, publish: n.publish, reopened };
  });
  await publish();
  // ADR 0056: a reopen changes the Open count for both sides; otherwise only the actor's own side needs the list update.
  await announceWorkChange(tree, p, actor.id, reopened ? undefined : [side]);
  return { itemId, project: await getProject(actor, tree, projectId, { peek: true }) };
};

// ───────────────────────── Status moves ─────────────────────────

const itemRef = { id: true, projectId: true, kind: true, fromSide: true, status: true, ownerId: true, createdById: true, cancelledAt: true, owner: { select: { fullName: true } } } as const;

const loadItem = async (actor: Actor, tree: OrgTree, id: string) => {
  const item = await prisma.workItem.findUnique({ where: { id }, select: itemRef });
  if (!item) throw new AppError(404, 'Item not found');
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, item.projectId).catch(() => {
    throw new AppError(404, 'Item not found');
  });
  return { item, p, scope };
};

/** Acknowledged or Done, by the receiving side. The first tap makes the owner; only the owner changes it later. */
export const setStatus = async (actor: Actor, tree: OrgTree, id: string, body: StatusBody) => {
  const { item, p } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  if (item.status === null || item.cancelledAt) throw new AppError(409, 'This item has no status');
  if (side === item.fromSide) throw new AppError(403, `Only ${SIDE_LABEL[otherSide(item.fromSide as Side)]} can change this status`);
  if (item.ownerId && item.ownerId !== actor.id) {
    const owner = item.owner?.fullName ?? 'someone else';
    throw new AppError(409, `Handled by ${owner} · only ${owner} can change this status.`);
  }
  if (body.copied && (item.kind !== 'WORK_UPDATE' || body.status !== 'DONE')) throw new AppError(400, 'Copy for client works on work updates only');
  if (item.status === body.status && item.ownerId === actor.id) return getProject(actor, tree, p.id, { peek: true });

  const now = new Date();
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({
      where: { id, status: item.status, ownerId: item.ownerId },
      data: { status: body.status, ownerId: actor.id, statusChangedAt: now },
    });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, {
      projectId: p.id,
      itemId: id,
      type: 'STATUS_CHANGED',
      actorId: actor.id,
      side,
      meta: { from: item.status, to: body.status, prevOwnerId: item.ownerId, ...(body.copied ? { copied: true } : {}) },
    }, now);
    // ADR 0037: the sending side hears that its item moved. In-app only.
    if (body.status === item.status) return async () => undefined;
    const sender = item.fromSide as Side;
    const n = await workNotice(tx, tree, p, { type: NOTIFICATION_TYPE.WORK_STATUS_CHANGED, to: [sender], fromSide: side, actorId: actor.id, itemId: id, popup: false, kind: item.kind, status: body.status }, now);
    return n.publish;
  });
  await publish();
  return getProject(actor, tree, p.id, { peek: true });
};

/** A leader or manager of the receiving team takes the item over. */
export const takeOver = async (actor: Actor, tree: OrgTree, id: string) => {
  const { item, p, scope } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  if (item.status === null || item.cancelledAt) throw new AppError(409, 'This item has no status');
  if (side === item.fromSide || !canTakeOver(scope, receivingTeamId(p, item.fromSide as Side))) {
    throw new AppError(403, 'Only a team leader or manager can take over');
  }
  if (!item.ownerId || item.ownerId === actor.id) throw new AppError(409, 'Nobody else owns this item');
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({ where: { id, ownerId: item.ownerId }, data: { ownerId: actor.id } });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, { projectId: p.id, itemId: id, type: 'TOOK_OVER', actorId: actor.id, side, meta: { fromUserId: item.ownerId, fromName: item.owner?.fullName ?? null } }, now);
  });
  return getProject(actor, tree, p.id, { peek: true });
};

/** Reverts the caller's own last status change on the item, within the undo window. */
export const undo = async (actor: Actor, tree: OrgTree, id: string, now: Date = new Date()) => {
  const { item, p } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  const last = await prisma.workEvent.findFirst({
    where: { itemId: id, type: { in: ['STATUS_CHANGED', 'TOOK_OVER'] } },
    orderBy: { id: 'desc' },
    select: { type: true, actorId: true, createdAt: true, meta: true },
  });
  const meta = (last?.meta ?? {}) as { from?: string; to?: string; prevOwnerId?: string | null; undo?: boolean; auto?: boolean };
  const ok =
    last &&
    last.type === 'STATUS_CHANGED' &&
    last.actorId === actor.id &&
    !meta.undo &&
    !meta.auto &&
    now.getTime() - last.createdAt.getTime() <= UNDO_WINDOW_MS &&
    item.status === meta.to &&
    item.ownerId === actor.id;
  if (!ok) throw new AppError(409, 'This can no longer be undone');
  const back = meta.from as 'NEW' | 'ACKNOWLEDGED' | 'DONE';
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({
      where: { id, status: item.status, ownerId: actor.id },
      data: { status: back, ownerId: meta.prevOwnerId ?? null, statusChangedAt: back === 'NEW' ? null : now },
    });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, {
      projectId: p.id,
      itemId: id,
      type: 'STATUS_CHANGED',
      actorId: actor.id,
      side,
      meta: { from: item.status, to: back, prevOwnerId: actor.id, undo: true },
    }, now);
  });
  return getProject(actor, tree, p.id, { peek: true });
};

/** The sender cancels their own item while it is still New. */
export const cancel = async (actor: Actor, tree: OrgTree, id: string) => {
  const { item, p } = await loadItem(actor, tree, id);
  const side = requireSide(actor, tree, p);
  if (item.createdById !== actor.id) throw new AppError(403, 'Only the person who sent it can cancel it');
  if (item.status !== 'NEW' || item.cancelledAt) throw new AppError(409, 'Only a New item can be cancelled');
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({ where: { id, status: 'NEW', cancelledAt: null }, data: { cancelledAt: now } });
    if (count !== 1) throw new AppError(409, RACED);
    await logEvent(tx, { projectId: p.id, itemId: id, type: 'CANCELLED', actorId: actor.id, side }, now);
  });
  return getProject(actor, tree, p.id, { peek: true });
};

export { NOT_FOUND };
