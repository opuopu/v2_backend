// ADR 0140 §9: what Meta's error codes mean for us. Checked on 2026-12-29 against
// https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes

/** The number is not a WhatsApp user or the message cannot be delivered to it: the client becomes UNREACHABLE. */
export const WA_UNDELIVERABLE_CODES: ReadonlySet<number> = new Set([
  131026, // Message undeliverable (not a WhatsApp number, terms not accepted, old app)
  1013, // User is not a WhatsApp user (older code, still sent by some accounts)
]);

/** The client opted out of marketing messages: sets `optedOut` (ADR 0140 §8). */
export const WA_OPT_OUT_CODE = 131050;

/** The 24-hour window is closed: only a template may go out. */
export const WA_WINDOW_CLOSED_CODE = 131047;

/** Codes worth trying again later (rate and capacity limits, temporary errors). Anything else of 4xx is final. */
const RETRYABLE: ReadonlySet<number> = new Set([
  1, // API unknown
  2, // API service (temporary)
  4, // App rate limit
  80007, // WABA rate limit
  130429, // Throughput limit
  131000, // Something went wrong
  131016, // Service unavailable
  131056, // Pair rate limit (same recipient, too fast)
  133004, // Server temporarily unavailable
]);

/** Whether a failed Graph call is worth retrying: network errors, 5xx, 429 and the codes above. */
export const isRetryable = (status: number | null, code: number | null): boolean => {
  if (status === null) return true;
  if (code !== null && RETRYABLE.has(code)) return true;
  if (status === 429 || status >= 500) return code === null || !FINAL.has(code);
  return false;
};

/** Codes that never succeed on a retry, whatever the HTTP status. */
const FINAL: ReadonlySet<number> = new Set([131026, 131047, 131048, 131049, 131050, 131051, 131053, 132000, 132001, 132015, 132016, 131021, 131030, 131031, 133010, 100, 190]);

const REASONS: Record<number, string> = {
  131026: 'This number cannot receive WhatsApp messages',
  131042: "WhatsApp couldn't charge the payment method. Check billing in Meta Business.",
  1013: 'This number cannot receive WhatsApp messages',
  131047: 'The reply window is closed — send an approved template',
  131048: 'WhatsApp limited sending from our number (spam rate)',
  131049: 'WhatsApp held this message back to protect engagement',
  131050: 'The client stopped marketing messages',
  131051: 'WhatsApp does not support this message type',
  131053: 'WhatsApp could not take this file',
  131056: 'Too many messages to this client in a short time',
  132000: 'The template variables do not match the template',
  132001: 'The template does not exist in this language or is not approved',
  132015: 'The template is paused for low quality',
  132016: 'The template is disabled',
  131030: 'This number is not on the test recipient list',
  131031: 'Our WhatsApp account is restricted',
  133010: 'Our WhatsApp number is not registered',
  190: 'The WhatsApp access token is not valid',
};

/** A short reason for the person who sent it. Meta's own text is the fallback (it holds no secrets). */
export const waFailReason = (code: number | null, fallback?: string | null): string =>
  (code !== null ? REASONS[code] : undefined) ?? (fallback ? fallback.slice(0, 300) : 'WhatsApp could not send this message');
