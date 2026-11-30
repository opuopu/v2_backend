import { createHash } from 'crypto';
import AppError from '../../errors/AppError';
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

/** ADR 0043: a short label for a device, from its user agent ("Chrome on Windows"). */
export const browserLabel = (ua: string | null): string => {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const os = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return os ? `${browser} on ${os}` : browser;
};

/** ADR 0043: the first 16 hex characters of the endpoint's SHA-256; lets a page find "this device" without the endpoint. */
export const endpointKey = (endpoint: string): string => createHash('sha256').update(endpoint).digest('hex').slice(0, 16);

/** ADR 0043: the caller's devices receiving notifications. Endpoint and keys never leave the server. */
export const listDevices = async (userId: string) => {
  const rows = await prisma.pushSubscription.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, endpoint: true, userAgent: true, createdAt: true, lastUsedAt: true },
  });
  return rows.map((r) => ({ id: r.id, browser: browserLabel(r.userAgent), createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, key: endpointKey(r.endpoint) }));
};

/** ADR 0043: removes one of the caller's devices. Someone else's id, or an unknown one, is 404 and nothing changes. */
export const removeDevice = async (userId: string, id: string) => {
  const { count } = await prisma.pushSubscription.deleteMany({ where: { id, userId } });
  if (count === 0) throw new AppError(404, 'Device not found');
  return { removed: true };
};
