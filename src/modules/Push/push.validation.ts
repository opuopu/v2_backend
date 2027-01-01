import { z } from 'zod';

// The server posts to the endpoint a browser hands in, so only the browsers' own push services are
// accepted (https, standard port, no login in the address). Anything else would let a caller make the
// worker send requests to an address of their choosing.
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'web.push.apple.com'];
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

export const isPushServiceEndpoint = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
};

const endpoint = z.string().max(1000).refine(isPushServiceEndpoint, 'Not a browser push service address');
const base64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+={0,2}$/, 'Not a valid key');

export const subscribeSchema = z
  .object({
    endpoint,
    keys: z.object({ p256dh: base64url(200), auth: base64url(64) }).strict(),
    expirationTime: z.number().nullable().optional(),
  })
  .strict();

export const subscriptionIdSchema = z.string().uuid();

export const unsubscribeSchema = z.object({ endpoint: z.string().min(1).max(1000) }).strict();

export const notificationSettingsSchema = z
  .object({
    pushAllGroupMessages: z.boolean().optional(),
    pushShowPreview: z.boolean().optional(),
    notifySound: z.boolean().optional(),
    notifyBrowser: z.boolean().optional(),
    // ADR 0043: Web Push for every event, and landing on Activity after login.
    notifyPush: z.boolean().optional(),
    openActivityOnLogin: z.boolean().optional(),
    // ADR 0060 §5.4 (T-281): a Lead's "Play sound for every notification".
    leadSoundAll: z.boolean().optional(),
    // On-screen notification: "Show message text in pop-ups".
    popupText: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change');
