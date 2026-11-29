import webpush from 'web-push';
import config from '../config';

// Web Push (ADR 0029) behind one small adapter. Without the three VAPID values push is off:
// nothing is queued or sent, and the public key route says so.

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type PushResult = 'sent' | 'gone' | 'failed';

export const pushEnabled = (): boolean => config.vapid !== null;

export const vapidPublicKey = (): string | null => config.vapid?.publicKey ?? null;

/** Sends one encrypted payload. 404/410 means the browser dropped the subscription ("gone"). Never throws. */
export const sendPush = async (target: PushTarget, payload: object, options: { urgency?: 'normal' | 'high' } = {}): Promise<PushResult> => {
  if (!config.vapid) return 'failed';
  try {
    await webpush.sendNotification({ endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } }, JSON.stringify(payload), {
      vapidDetails: { subject: config.vapid.subject, publicKey: config.vapid.publicKey, privateKey: config.vapid.privateKey },
      TTL: 24 * 60 * 60,
      urgency: options.urgency ?? 'normal',
      timeout: 10_000,
    });
    return 'sent';
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) return 'gone';
    console.warn('Push failed', status ?? '', (err as Error).message);
    return 'failed';
  }
};
