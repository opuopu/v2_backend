import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { decodeCursor, encodeCursor } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import { broadcast } from '../../lib/realtime';
import { FILTER_TYPES, isSystemType, SYSTEM_TYPES, type ActivityFilter, type NotificationType } from './notification.constant';

type Json = Prisma.InputJsonValue;
type Created = { id: bigint; recipientId: string; type: string; payload: unknown; createdAt: Date };

/**
 * Saves one row per recipient inside the caller's transaction and returns `publish`. The caller
 * runs `publish()` only after the transaction has committed, so a rolled-back change sends no
 * event. A failed push is logged by the adapter and never fails the request.
 */
export const notify = async (
  tx: Prisma.TransactionClient,
  recipients: string[],
  type: NotificationType,
  payload: Json,
  opts: { muted?: Set<string> } = {},
): Promise<{ publish: () => Promise<void> }> => {
  let ids = [...new Set(recipients)];
  const system = isSystemType(type);
  if (system && ids.length) {
    // ADR 0047 (T-218): a system notice reaches active Super Admins only, whoever the caller named.
    const admins = await tx.user.findMany({ where: { id: { in: ids }, systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null }, select: { id: true } });
    ids = admins.map((a) => a.id);
  }
  if (ids.length === 0) return { publish: async () => undefined };
  const rows: Created[] = await tx.notification.createManyAndReturn({
    data: ids.map((recipientId) => ({ recipientId, type, payload })),
    select: { id: true, recipientId: true, type: true, payload: true, createdAt: true },
  });
  // System notices make no live toast or badge change; they wait on the System log.
  if (system) return { publish: async () => undefined };
  return {
    publish: async () => {
      await Promise.all(
        rows.map((r) =>
          broadcast([r.recipientId], {
            type: 'notification',
            // ADR 0043: a muted recipient still gets the event (Activity, counts) but no toast, sound or pop-up.
            notification: { id: r.id.toString(), type: r.type, payload: r.payload, createdAt: r.createdAt, ...(opts.muted?.has(r.recipientId) ? { muted: true } : {}) },
          }),
        ),
      );
    },
  };
};

/** For callers with no transaction of their own: saves, commits, then publishes. */
export const notifyNow = async (recipients: string[], type: NotificationType, payload: Json) => {
  const { publish } = await prisma.$transaction((tx) => notify(tx, recipients, type, payload));
  await publish();
};

const select = { id: true, type: true, payload: true, readAt: true, createdAt: true } as const;

const projectIdOf = (payload: unknown): string | null => {
  const v = payload && typeof payload === 'object' ? (payload as { projectId?: unknown }).projectId : null;
  return typeof v === 'string' ? v : null;
};

/** ADR 0047: rows after this cursor in (createdAt desc, id desc). A bare number is the older id cursor. */
const afterCursor = (cursor: string | undefined): Prisma.NotificationWhereInput => {
  if (!cursor) return {};
  if (/^\d{1,18}$/.test(cursor)) return { id: { lt: BigInt(cursor) } };
  const c = decodeCursor(cursor);
  if (!c || !/^\d{1,18}$/.test(c.id)) throw new AppError(400, 'Invalid cursor');
  const id = BigInt(c.id);
  if (!c.t) return { id: { lt: id } };
  const t = new Date(c.t);
  return { OR: [{ createdAt: { lt: t } }, { createdAt: t, id: { lt: id } }] };
};

/**
 * ADR 0043, 0047: the caller's notifications, newest first, keyset-paged on (createdAt, id) with an Activity filter.
 * Each row says whether the caller muted its project. Only the caller's own rows are ever read. The unread count
 * has its own route (unreadCount below), so a page never counts.
 */
export const listMyNotifications = async (userId: string, query: { cursor?: string; limit: number; filter?: ActivityFilter }) => {
  const filter = query.filter ?? 'all';
  const where: Prisma.NotificationWhereInput = {
    recipientId: userId,
    ...(filter === 'unread' ? { readAt: null } : {}),
    ...(filter === 'updates' || filter === 'meetings' || filter === 'issues' ? { type: { in: FILTER_TYPES[filter] } } : {}),
    AND: [afterCursor(query.cursor), { type: { notIn: SYSTEM_TYPES } }],
  };
  const rows = await prisma.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: query.limit + 1, select });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > query.limit && last ? encodeCursor({ p: 0, t: last.createdAt.toISOString(), id: last.id.toString() }) : null;
  const projectIds = [...new Set(page.map((r) => projectIdOf(r.payload)).filter((x): x is string => x !== null))];
  const mutes = projectIds.length ? await prisma.projectMute.findMany({ where: { userId, projectId: { in: projectIds } }, select: { projectId: true } }) : [];
  const muted = new Set(mutes.map((m) => m.projectId));
  const data = page.map((r) => {
    const projectId = projectIdOf(r.payload);
    return { ...r, muted: projectId !== null && muted.has(projectId) };
  });
  return { data, nextCursor };
};

/** ADR 0047: one count on the (recipientId, readAt) index; never loads rows. */
export const unreadCount = async (userId: string): Promise<number> =>
  prisma.notification.count({ where: { recipientId: userId, readAt: null, type: { notIn: SYSTEM_TYPES } } });

/** ADR 0047 (T-218): the System log, the caller's (a Super Admin's) technical notices, newest first, 20 a page. */
export const listSystemNotices = async (userId: string, query: { cursor?: string; limit: number }) => {
  const rows = await prisma.notification.findMany({
    where: { recipientId: userId, type: { in: SYSTEM_TYPES }, AND: [afterCursor(query.cursor)] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    select,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > query.limit && last ? encodeCursor({ p: 0, t: last.createdAt.toISOString(), id: last.id.toString() }) : null;
  return { data: page, nextCursor };
};

/** ADR 0047: notifications are kept 90 days. Deleted in batches; work history and the audit log are separate tables. */
export const RETENTION_DAYS = 90;
export const deleteOldNotifications = async (now: Date = new Date(), batch = 5000, only?: { recipientIds: string[] }): Promise<number> => {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const where: Prisma.NotificationWhereInput = { createdAt: { lt: cutoff }, ...(only ? { recipientId: { in: only.recipientIds } } : {}) };
  let total = 0;
  for (;;) {
    const ids = await prisma.notification.findMany({ where, select: { id: true }, take: batch });
    if (ids.length === 0) break;
    total += (await prisma.notification.deleteMany({ where: { id: { in: ids.map((r) => r.id) } } })).count;
    if (ids.length < batch) break;
  }
  return total;
};

/** ADR 0043: the caller opened Meetings or Issues; that count starts again from now. */
export const markSeen = async (userId: string, area: 'meetings' | 'issues', now: Date = new Date()) => {
  await prisma.user.update({ where: { id: userId }, data: area === 'meetings' ? { meetingsSeenAt: now } : { issuesSeenAt: now }, select: { id: true } });
  return { area, seenAt: now };
};

/** Only the caller's own row can change; anyone else's looks like a missing one. */
export const markRead = async (userId: string, id: string) => {
  const { count } = await prisma.notification.updateMany({
    where: { id: BigInt(id), recipientId: userId, readAt: null },
    data: { readAt: new Date() },
  });
  if (count === 0) {
    const exists = await prisma.notification.findFirst({
      where: { id: BigInt(id), recipientId: userId },
      select: { id: true },
    });
    if (!exists) throw new AppError(404, 'Notification not found');
  }
};

export const markAllRead = async (userId: string): Promise<number> => {
  const { count } = await prisma.notification.updateMany({
    where: { recipientId: userId, readAt: null },
    data: { readAt: new Date() },
  });
  return count;
};

/** ADR 0037: the caller's unread rows about this project, or only this item when one is given. */
export const markItemRead = async (userId: string, projectId: string, itemId?: string): Promise<number> => {
  const { count } = await prisma.notification.updateMany({
    where: {
      recipientId: userId,
      readAt: null,
      AND: [{ payload: { path: ['projectId'], equals: projectId } }, ...(itemId ? [{ payload: { path: ['itemId'], equals: itemId } }] : [])],
    },
    data: { readAt: new Date() },
  });
  return count;
};
