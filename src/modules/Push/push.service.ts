import { prisma } from '../../lib/prisma';
import { pushEnabled, vapidPublicKey } from '../../lib/webPush';

// Saving and removing a browser's push subscription (ADR 0029). Each call touches only the caller's rows.

/** Browsers kept per person; the oldest goes when a new one comes past this. */
export const MAX_SUBSCRIPTIONS = 10;

export const publicKey = () => ({ enabled: pushEnabled(), publicKey: vapidPublicKey() });

/**
 * Saves this browser for the caller. The same browser sending again updates its keys. A browser last
 * used by someone else (logged out without the portal removing it) now belongs to the caller.
 */
export const subscribe = async (userId: string, input: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent: string | null) => {
  const data = { userId, p256dh: input.keys.p256dh, auth: input.keys.auth, userAgent: userAgent?.slice(0, 300) ?? null };
  await prisma.pushSubscription.upsert({ where: { endpoint: input.endpoint }, create: { endpoint: input.endpoint, ...data }, update: data });
  const rows = await prisma.pushSubscription.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  if (rows.length > MAX_SUBSCRIPTIONS) await prisma.pushSubscription.deleteMany({ where: { id: { in: rows.slice(MAX_SUBSCRIPTIONS).map((r) => r.id) } } });
  return { saved: true };
};

/** Removes this browser, only if it is the caller's. Someone else's endpoint is left alone and gives the same answer. */
export const unsubscribe = async (userId: string, endpoint: string) => {
  await prisma.pushSubscription.deleteMany({ where: { endpoint, userId } });
  return { removed: true };
};
