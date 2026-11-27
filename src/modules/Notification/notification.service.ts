import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { broadcast } from '../../lib/realtime';
import type { NotificationType } from './notification.constant';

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
): Promise<{ publish: () => Promise<void> }> => {
  const ids = [...new Set(recipients)];
  if (ids.length === 0) return { publish: async () => undefined };
  const rows: Created[] = await tx.notification.createManyAndReturn({
    data: ids.map((recipientId) => ({ recipientId, type, payload })),
    select: { id: true, recipientId: true, type: true, payload: true, createdAt: true },
  });
  return {
    publish: async () => {
      await Promise.all(
        rows.map((r) =>
          broadcast([r.recipientId], {
            type: 'notification',
            notification: { id: r.id.toString(), type: r.type, payload: r.payload, createdAt: r.createdAt },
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

export const listMyNotifications = async (userId: string, query: { cursor?: string; limit: number }) => {
  const rows = await prisma.notification.findMany({
    where: { recipientId: userId, ...(query.cursor ? { id: { lt: BigInt(query.cursor) } } : {}) },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select,
  });
  const page = rows.slice(0, query.limit);
  const nextCursor = rows.length > query.limit ? String(page[page.length - 1].id) : null;
  const unreadCount = await prisma.notification.count({ where: { recipientId: userId, readAt: null } });
  return { data: page, nextCursor, unreadCount };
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
