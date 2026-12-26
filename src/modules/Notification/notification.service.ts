import { randomUUID } from 'crypto';
import type { Prisma } from '../../../generated/prisma/client';
import { features } from '../../config/features';
import AppError from '../../errors/AppError';
import { decodeCursor, encodeCursor } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import type { NoticePush } from '../Push/push.deliver';
import { defaultDelivery, DELIVERY, type Delivery } from './notification.delivery';
import { queueFanout } from './notification.fanout';
import { FILTER_TYPES, isSystemType, NOTIFICATION_TYPE, SYSTEM_TYPES, URGENT_TYPES, type ActivityFilter, type NotificationType } from './notification.constant';

type Json = Prisma.InputJsonValue;
type Created = { id: bigint; recipientId: string; type: string; payload: unknown; createdAt: Date };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ADR 0051: a uuid field of the payload, or null when it is missing or not a uuid. */
const uuidField = (payload: unknown, key: 'projectId' | 'itemId'): string | null => {
  const v = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : null;
  return typeof v === 'string' && UUID.test(v) ? v : null;
};

/**
 * Saves one row per recipient inside the caller's transaction and returns `publish`. The caller
 * runs `publish()` only after the transaction has committed, so a rolled-back change sends no
 * event. ADR 0051: publish() only queues one fan-out job (one broadcast with one shared payload,
 * then the pushes, in the worker); it never waits on Centrifugo or a push endpoint.
 */
export const notify = async (
  tx: Prisma.TransactionClient,
  recipients: string[],
  type: NotificationType,
  payload: Json,
  opts: { push?: { userIds: string[]; notice: NoticePush }; delivery?: Map<string, Delivery>; eventType?: 'notification' | 'sla.alert' } = {},
): Promise<{ publish: () => Promise<void> }> => {
  let ids = [...new Set(recipients)];
  const system = isSystemType(type);
  if (system && ids.length) {
    // ADR 0047 (T-218): a system notice reaches active Super Admins only, whoever the caller named.
    const admins = await tx.user.findMany({ where: { id: { in: ids }, systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null }, select: { id: true } });
    ids = admins.map((a) => a.id);
  }
  if (ids.length === 0) return { publish: async () => undefined };
  // ADR 0051: one eventId for every recipient's row; projectId and itemId copied out for indexed look-ups.
  const eventId = randomUUID();
  const projectId = uuidField(payload, 'projectId');
  const itemId = uuidField(payload, 'itemId');
  // ADR 0060 §5.4 (T-281): each row keeps its delivery class (normal, silent, escalation) in the payload.
  const base = defaultDelivery(type);
  const classOf = (id: string): Delivery => opts.delivery?.get(id) ?? base;
  const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, Json>) : null;
  const rows: Created[] = await tx.notification.createManyAndReturn({
    data: ids.map((recipientId) => ({ recipientId, type, payload: obj ? { ...obj, delivery: classOf(recipientId) } : payload, eventId, projectId, itemId })),
    select: { id: true, recipientId: true, type: true, payload: true, createdAt: true },
  });
  // System notices make no live toast or badge change; they wait on the System log.
  if (system) return { publish: async () => undefined };
  const saved = new Set(rows.map((r) => r.recipientId));
  // T-282: an SLA alert (Nobody holding) goes out as `sla.alert`; the browser treats it as a loud notification.
  // T-281: one shared event; silentFor names the people whose screens count it without a sound.
  const silentFor = [...saved].filter((id) => classOf(id) === DELIVERY.SILENT);
  const event = { ...sharedEvent(eventId, type, payload, { projectId, itemId, createdAt: rows[0]?.createdAt ?? new Date() }), delivery: base, silentFor, ...(opts.eventType ? { type: opts.eventType } : {}) };
  // Push only to people who got a row (never a Super-Admin-only filter bypass), whom the caller allowed, and who are not silent.
  const push = opts.push ? { userIds: opts.push.userIds.filter((id) => saved.has(id) && classOf(id) !== DELIVERY.SILENT), notice: opts.push.notice } : undefined;
  return { publish: () => queueFanout({ userIds: [...saved], event, ...(push ? { push } : {}) }) };
};

/**
 * ADR 0051: one payload for every recipient. Per-person details (row id, muted) are not in it; the client
 * knows its own mutes and marks a live row read by eventId.
 */
export const sharedEvent = (
  eventId: string,
  type: NotificationType,
  payload: Json,
  cols: { projectId: string | null; itemId: string | null; createdAt: Date },
): Record<string, unknown> => {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  return {
    ...p,
    type: 'notification',
    eventId,
    notificationType: type,
    projectId: cols.projectId,
    itemId: cols.itemId,
    actorId: typeof p.byId === 'string' ? p.byId : null,
    createdAt: cols.createdAt,
  };
};

/** For callers with no transaction of their own: saves, commits, then publishes. */
export const notifyNow = async (recipients: string[], type: NotificationType, payload: Json) => {
  const { publish } = await prisma.$transaction((tx) => notify(tx, recipients, type, payload));
  await publish();
};

const select = { id: true, eventId: true, projectId: true, type: true, payload: true, readAt: true, createdAt: true } as const;

/** The project of a row: the column, or the payload for a row the backfill could not fill. */
const projectIdOf = (row: { projectId?: string | null; payload: unknown }): string | null => row.projectId ?? uuidField(row.payload, 'projectId');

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
 * T-337: while FEATURE_CLIENT_UPDATES is off, the caller's reminders and escalations of Client update due rows stay
 * out of the Activity list and its counts. They are found with a positive match and left out by id, because a negated
 * JSON path test would also drop every notice that has no ticket type.
 */
export const featureNoticeWhere = async (userId: string): Promise<Prisma.NotificationWhereInput> => {
  if (features.clientUpdates) return {};
  const hidden = await prisma.notification.findMany({
    where: { recipientId: userId, type: { in: [NOTIFICATION_TYPE.TICKET_REMINDER, NOTIFICATION_TYPE.TICKET_ESCALATED] }, payload: { path: ['ticketType'], equals: 'CLIENT_UPDATE_DUE' } },
    select: { id: true },
  });
  return hidden.length ? { id: { notIn: hidden.map((h) => h.id) } } : {};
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
    // T-327: the urgent notices, read or not; the badge counts the unread ones (urgentCount below).
    ...(filter === 'urgent' ? { type: { in: URGENT_TYPES } } : {}),
    AND: [afterCursor(query.cursor), { type: { notIn: SYSTEM_TYPES } }, await featureNoticeWhere(userId)],
  };
  const rows = await prisma.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: query.limit + 1, select });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > query.limit && last ? encodeCursor({ p: 0, t: last.createdAt.toISOString(), id: last.id.toString() }) : null;
  const projectIds = [...new Set(page.map((r) => projectIdOf(r)).filter((x): x is string => x !== null))];
  const mutes = projectIds.length ? await prisma.projectMute.findMany({ where: { userId, projectId: { in: projectIds } }, select: { projectId: true } }) : [];
  const muted = new Set(mutes.map((m) => m.projectId));
  const data = page.map((r) => {
    const projectId = projectIdOf(r);
    return { ...r, muted: projectId !== null && muted.has(projectId) };
  });
  return { data, nextCursor };
};

/** ADR 0047: one count on the (recipientId, readAt) index; never loads rows. */
export const unreadCount = async (userId: string): Promise<number> =>
  prisma.notification.count({ where: { recipientId: userId, readAt: null, type: { notIn: SYSTEM_TYPES }, ...(await featureNoticeWhere(userId)) } });

/** T-327: the Activity badge: the caller's unread urgent notices only (URGENT_TYPES). Same index, never loads rows. */
export const urgentCount = async (userId: string): Promise<number> =>
  prisma.notification.count({ where: { recipientId: userId, readAt: null, type: { in: URGENT_TYPES }, ...(await featureNoticeWhere(userId)) } });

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

/** ADR 0047, ADR 0129: notifications are kept 60 days. Deleted in batches; work history and the audit log are separate tables. */
export const RETENTION_DAYS = 60;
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

/** ADR 0037, 0051: the caller's unread rows about this project, or only this item when one is given (indexed columns). */
export const markItemRead = async (userId: string, projectId: string, itemId?: string): Promise<number> => {
  const { count } = await prisma.notification.updateMany({
    where: { recipientId: userId, readAt: null, projectId, ...(itemId ? { itemId } : {}) },
    data: { readAt: new Date() },
  });
  return count;
};

/** ADR 0051: the caller's own row of one event. Anyone else's event looks like a missing one. */
export const markEventRead = async (userId: string, eventId: string): Promise<void> => {
  const { count } = await prisma.notification.updateMany({ where: { recipientId: userId, eventId, readAt: null }, data: { readAt: new Date() } });
  if (count > 0) return;
  const exists = await prisma.notification.findFirst({ where: { recipientId: userId, eventId }, select: { id: true } });
  if (!exists) throw new AppError(404, 'Notification not found');
};
