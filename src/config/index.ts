import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';
import { allowedOriginsProblem } from './origins';

/** A number of days from the env, 1 to 180 (six months). */
const days = (usual: number) => z.preprocess((v) => (typeof v === 'string' && !v.trim() ? undefined : v), z.coerce.number().int().min(1).max(180).default(usual));

const envSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  BCRYPT_SALT_ROUND: z.coerce.number().int().positive().default(12),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_ACCESS_EXPIRES_IN: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  JWT_REFRESH_EXPIRES_IN: z.string().min(1),
  CORS_ORIGINS: z.string().min(1),
  // Number of reverse proxies in front of the API, so req.ip is the client's address (ADR 0011).
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // ADR 0119: requests per minute on /api/v1, per signed-in person and per IP without a session. 0 turns one off.
  API_USER_LIMIT_PER_MIN: z.coerce.number().int().min(0).default(300),
  API_IP_LIMIT_PER_MIN: z.coerce.number().int().min(0).default(120),
  // Frontend base URL for links in emails, such as invites.
  APP_URL: z.string().url().default('http://localhost:3001'),
  // Resend is required in production; without it, development prints mail to the console.
  RESEND_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  // S3 storage; MinIO locally (set S3_ENDPOINT), real S3 in production (leave it empty).
  S3_ENDPOINT: z.string().url().optional().or(z.literal('')),
  S3_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  // Centrifugo realtime (ADR 0004): token signing secret, HTTP API key and URL.
  CENTRIFUGO_TOKEN_SECRET: z.string().min(1),
  CENTRIFUGO_API_KEY: z.string().min(1),
  CENTRIFUGO_API_URL: z.string().url().default('http://127.0.0.1:8000'),
  // ADR 0110: "direct" publishes live events from the API right after commit (the queue only as fallback);
  // "queue" sends every event through the worker's queue as ADR 0051 did.
  REALTIME_PUBLISH: z.enum(['direct', 'queue']).default('direct'),
  // Read-only Google service account key (JSON), used by the worker for the KAM sync. Optional elsewhere.
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  // Shared secret for the optional Apps Script webhook. Without it the webhook refuses every call.
  SYNC_WEBHOOK_SECRET: z.string().optional(),
  // Web Push (ADR 0029). All three, or push is off. Subject is a mailto: or https: contact address.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  // ADR 0049: test accounts skip the temporary-password step in production only when this is "true".
  ALLOW_TEST_ACCOUNTS: z.string().optional(),
  // ADR 0052: chat is hidden unless this is "true". GET /chat/token works either way (live updates need it).
  CHAT_ENABLED: z.string().optional(),
  // ADR 0107: "true" makes the worker sync with the current KAM tab every 10 minutes: statuses and new orders.
  KAM_AUTO_SYNC: z.string().optional(),
  // The name of its second half before ADR 0107; "true" still turns the one run on.
  KAM_AUTO_IMPORT: z.string().optional(),
  // ADR 0104: the worker deletes old screenshots, PDFs and delivered BDT orders (it cannot be undone). Empty: only in production.
  FILE_RETENTION: z.string().optional(),
  // ADR 0105: how many days things are kept, whole days from 1 to 180. Empty: the default.
  BDT_RETENTION_DAYS: days(30),
  ISSUE_MEETING_RETENTION_DAYS: days(30),
  MESSAGE_FILE_RETENTION_DAYS: days(60),
  DC_FILE_RETENTION_DAYS: days(90),
  // ADR 0051 (T-236): connections each pg-boss instance (the API's sender, the worker) keeps open.
  PGBOSS_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  // ADR 0053 (T-241): the origins Centrifugo accepts; required (real https origins) in production.
  CENTRIFUGO_ALLOWED_ORIGINS: z.string().optional(),
  // ADR 0063 (T-309): AI drafts on Gemini. All optional: without a key the server starts and AI is "not set up".
  AI_PROVIDER: z.string().optional(),
  AI_MODEL: z.string().optional(),
  AI_API_KEY: z.string().optional(),
  AI_KEY_TIER: z.string().optional(),
  // ADR 0141: Groq for text answers.
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().optional(),
  GROQ_FAST_MODEL: z.string().optional(),
  // ADR 0141 §4: a Zoom Server-to-Server OAuth app for meeting transcripts. All three or none (meeting summary off).
  ZOOM_ACCOUNT_ID: z.string().optional(),
  ZOOM_CLIENT_ID: z.string().optional(),
  ZOOM_CLIENT_SECRET: z.string().optional(),
  // ADR 0140 §3: 32 bytes, base64, for the WhatsApp keys (AES-256-GCM). Optional: without it the server starts and the
  // WhatsApp settings page refuses to save keys.
  WA_SECRETS_KEY: z.string().optional(),
  // ADR 0140 §9: Graph API base URL. Empty: the current Graph version (tests point it at a mock server).
  WA_GRAPH_BASE: z.string().optional(),
});

// ADR 0140 §9: checked against Meta's changelog on 2026-12-29 (v27.0 is current; v21.0 is removed on 2027-01-21).
// https://developers.facebook.com/docs/graph-api/changelog
export const WA_GRAPH_DEFAULT_BASE = 'https://graph.facebook.com/v27.0';

export const AI_PROVIDERS = ['groq', 'gemini', 'fake'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];
export const AI_DEFAULT_MODEL = 'gemini-3.5-flash';
export const GROQ_DEFAULT_MODEL = 'llama-3.3-70b-versatile';
export const GROQ_DEFAULT_FAST_MODEL = 'llama-3.1-8b-instant';

export const loadConfig = (env: NodeJS.ProcessEnv) => {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  const e = parsed.data;
  // Equal secrets let a stolen refresh token pass for an access token if a check is ever missed. Warn, do not stop.
  if (e.JWT_ACCESS_SECRET === e.JWT_REFRESH_SECRET) {
    // eslint-disable-next-line no-console
    console.warn('WARNING: JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are the same. Set two different secrets.');
  }
  const vapidPublic = e.VAPID_PUBLIC_KEY?.trim() || null;
  const vapidPrivate = e.VAPID_PRIVATE_KEY?.trim() || null;
  const vapidSubject = e.VAPID_SUBJECT?.trim() || null;
  const vapidSet = [vapidPublic, vapidPrivate, vapidSubject].filter(Boolean).length;
  // Half a setup is a mistake, not "off": say so at startup. A bad subject would fail every push.
  if (vapidSet > 0 && vapidSet < 3) {
    throw new Error('Invalid environment configuration: set all of VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT, or none');
  }
  if (vapidSubject && !/^(mailto:|https:\/\/)/.test(vapidSubject)) {
    throw new Error('Invalid environment configuration: VAPID_SUBJECT must start with mailto: or https://');
  }
  const resendApiKey = e.RESEND_API_KEY?.trim() || null;
  const mailFrom = e.MAIL_FROM?.trim() || null;
  if (e.NODE_ENV === 'production' && (!resendApiKey || !mailFrom)) {
    throw new Error('Invalid environment configuration: RESEND_API_KEY and MAIL_FROM are required in production');
  }
  // ADR 0053 (T-241): an empty, placeholder or http origin list would refuse (or wrongly allow) live connections.
  const originsProblem = e.NODE_ENV === 'production' ? allowedOriginsProblem(e.CENTRIFUGO_ALLOWED_ORIGINS) : null;
  if (originsProblem) throw new Error(`Invalid environment configuration: ${originsProblem}`);
  // ADR 0063: an unknown provider or tier is a typo, not "off". The fake provider exists for tests only.
  // ADR 0141: empty means Groq when its key is set, else Gemini when its key is set (the old behaviour).
  const aiProvider = (e.AI_PROVIDER?.trim().toLowerCase() || (e.GROQ_API_KEY?.trim() ? 'groq' : e.AI_API_KEY?.trim() ? 'gemini' : null)) as AiProviderName | null;
  if (aiProvider && !AI_PROVIDERS.includes(aiProvider)) throw new Error('Invalid environment configuration: AI_PROVIDER must be groq, gemini or empty');
  const geminiModel = e.AI_MODEL?.trim() || AI_DEFAULT_MODEL;
  const groqModel = e.GROQ_MODEL?.trim() || GROQ_DEFAULT_MODEL;
  const aiModel = aiProvider === 'groq' ? groqModel : geminiModel;
  const aiFastModel = aiProvider === 'groq' ? e.GROQ_FAST_MODEL?.trim() || GROQ_DEFAULT_FAST_MODEL : aiModel;
  if (aiProvider === 'fake' && e.NODE_ENV === 'production') throw new Error('Invalid environment configuration: AI_PROVIDER=fake is for tests only');
  // ADR 0140: a key that is set but not 32 bytes is a mistake, not "off".
  const waKeyText = e.WA_SECRETS_KEY?.trim() || null;
  const waSecretsKey = waKeyText ? Buffer.from(waKeyText, 'base64') : null;
  if (waSecretsKey && waSecretsKey.length !== 32) throw new Error('Invalid environment configuration: WA_SECRETS_KEY must be 32 bytes, base64');
  const waGraphBase = (e.WA_GRAPH_BASE?.trim() || WA_GRAPH_DEFAULT_BASE).replace(/\/+$/, '');
  const zoomParts = [e.ZOOM_ACCOUNT_ID, e.ZOOM_CLIENT_ID, e.ZOOM_CLIENT_SECRET].map((v) => v?.trim() || null);
  const zoomSet = zoomParts.filter(Boolean).length;
  if (zoomSet > 0 && zoomSet < 3) throw new Error('Invalid environment configuration: set all of ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET, or none');
  const aiKeyTier = e.AI_KEY_TIER?.trim().toLowerCase() || 'free';
  if (aiKeyTier !== 'free' && aiKeyTier !== 'paid') throw new Error('Invalid environment configuration: AI_KEY_TIER must be free or paid');
  return {
    app_url: e.APP_URL.replace(/\/+$/, ''),
    resend_api_key: resendApiKey,
    mail_from: mailFrom,
    NODE_ENV: e.NODE_ENV,
    port: e.PORT,
    bcrypt_salt_rounds: e.BCRYPT_SALT_ROUND,
    database_url: e.DATABASE_URL,
    jwt_access_secret: e.JWT_ACCESS_SECRET,
    jwt_access_expires_in: e.JWT_ACCESS_EXPIRES_IN,
    jwt_refresh_secret: e.JWT_REFRESH_SECRET,
    jwt_refresh_expires_in: e.JWT_REFRESH_EXPIRES_IN,
    cors_origins: e.CORS_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    trust_proxy: e.TRUST_PROXY,
    api_user_limit_per_min: e.API_USER_LIMIT_PER_MIN,
    api_ip_limit_per_min: e.API_IP_LIMIT_PER_MIN,
    s3_endpoint: e.S3_ENDPOINT?.trim() || null,
    s3_region: e.S3_REGION,
    s3_bucket: e.S3_BUCKET,
    s3_access_key_id: e.S3_ACCESS_KEY_ID,
    s3_secret_access_key: e.S3_SECRET_ACCESS_KEY,
    centrifugo_token_secret: e.CENTRIFUGO_TOKEN_SECRET,
    centrifugo_api_key: e.CENTRIFUGO_API_KEY,
    centrifugo_api_url: e.CENTRIFUGO_API_URL.replace(/\/+$/, ''),
    realtime_publish: e.REALTIME_PUBLISH,
    google_service_account_json: e.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || null,
    sync_webhook_secret: e.SYNC_WEBHOOK_SECRET?.trim() || null,
    allow_test_accounts: e.ALLOW_TEST_ACCOUNTS?.trim() === 'true',
    chat_enabled: e.CHAT_ENABLED?.trim() === 'true',
    kam_auto_sync: e.KAM_AUTO_SYNC?.trim() === 'true' || e.KAM_AUTO_IMPORT?.trim() === 'true',
    file_retention: e.FILE_RETENTION?.trim() ? e.FILE_RETENTION.trim() === 'true' : e.NODE_ENV === 'production',
    retention_days: { bdt: e.BDT_RETENTION_DAYS, issueMeeting: e.ISSUE_MEETING_RETENTION_DAYS, messageFile: e.MESSAGE_FILE_RETENTION_DAYS, dcFile: e.DC_FILE_RETENTION_DAYS },
    pgboss_pool_max: e.PGBOSS_POOL_MAX,
    ai: {
      provider: aiProvider,
      /** The active provider's main model. */
      model: aiModel,
      /** The active provider's small, fast model (the main model when the provider has no second one). */
      fastModel: aiFastModel,
      /** The Gemini key (also used for requests with files when Groq is active). */
      apiKey: e.AI_API_KEY?.trim() || null,
      geminiModel,
      groqApiKey: e.GROQ_API_KEY?.trim() || null,
      keyTier: aiKeyTier as 'free' | 'paid',
    },
    zoom: zoomSet === 3 ? { accountId: zoomParts[0]!, clientId: zoomParts[1]!, clientSecret: zoomParts[2]! } : null,
    wa: { secretsKey: waSecretsKey, graphBase: waGraphBase },
    vapid: vapidPublic && vapidPrivate && vapidSubject ? { publicKey: vapidPublic, privateKey: vapidPrivate, subject: vapidSubject } : null,
  };
};

dotenv.config({ path: path.join(process.cwd(), '.env') });

export default loadConfig(process.env);
