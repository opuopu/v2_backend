import https from 'https';
import webpush from 'web-push';
import config from '../config';

// Web Push (ADR 0029) behind one small adapter. Without the three VAPID values push is off:
// nothing is queued or sent, and the public key route says so.

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
/** ADR 0051: 'retry' is a 5xx or 429 answer worth another try; 'failed' is anything else (timeout, 4xx, network). */
export type PushResult = 'sent' | 'gone' | 'retry' | 'failed';

/** ADR 0051: a push endpoint that does not answer within this is cut off. */
export const PUSH_TIMEOUT_MS = 5_000;

export const pushEnabled = (): boolean => config.vapid !== null;

export const vapidPublicKey = (): string | null => config.vapid?.publicKey ?? null;

/**
 * ADR 0051 (T-237): pushes reuse TLS connections to the push services instead of a new handshake each time.
 * Bounded so a slow push service cannot open thousands of sockets.
 */
const pushAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });

/** A VAPID token lasts this long (the spec allows at most 24 h) and is re-signed when less than VAPID_REFRESH_S is left. */
export const VAPID_TTL_S = 12 * 60 * 60;
export const VAPID_REFRESH_S = 60 * 60;
const vapidCache = new Map<string, { authorization: string; expiresAt: number }>();

/**
 * ADR 0051 (T-237): the VAPID Authorization header for one push service. It depends only on the service's
 * origin, so it is signed once and reused (signing is most of a push's CPU cost) rather than per push.
 */
export const vapidAuthorization = (endpoint: string, nowS: number = Math.floor(Date.now() / 1000)): string | null => {
  if (!config.vapid) return null;
  const audience = new URL(endpoint).origin;
  const hit = vapidCache.get(audience);
  if (hit && hit.expiresAt - nowS > VAPID_REFRESH_S) return hit.authorization;
  const expiresAt = nowS + VAPID_TTL_S;
  const { Authorization } = webpush.getVapidHeaders(audience, config.vapid.subject, config.vapid.publicKey, config.vapid.privateKey, 'aes128gcm', expiresAt);
  vapidCache.set(audience, { authorization: Authorization, expiresAt });
  return Authorization;
};

/** Sends one encrypted payload. 404/410 means the browser dropped the subscription ("gone"). Never throws. */
export const sendPush = async (target: PushTarget, payload: object, options: { urgency?: 'normal' | 'high' } = {}): Promise<PushResult> => {
  if (!config.vapid) return 'failed';
  try {
    await webpush.sendNotification({ endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } }, JSON.stringify(payload), {
      // The cached header replaces per-push signing. No vapidDetails here (and setVapidDetails is never
      // called), so the library does not sign again.
      headers: { Authorization: vapidAuthorization(target.endpoint) as string },
      agent: pushAgent,
      TTL: 24 * 60 * 60,
      urgency: options.urgency ?? 'normal',
      timeout: PUSH_TIMEOUT_MS,
    });
    return 'sent';
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) return 'gone';
    if (status === 429 || (status !== undefined && status >= 500)) return 'retry';
    console.warn('Push failed', status ?? '', (err as Error).message);
    return 'failed';
  }
};
