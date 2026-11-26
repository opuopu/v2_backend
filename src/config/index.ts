import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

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
  // Frontend base URL for links in emails, such as invites.
  APP_URL: z.string().url().default('http://localhost:3000'),
  // Resend is required in production; without it, development prints mail to the console.
  RESEND_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().optional(),
});

export const loadConfig = (env: NodeJS.ProcessEnv) => {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  const e = parsed.data;
  const resendApiKey = e.RESEND_API_KEY?.trim() || null;
  const mailFrom = e.MAIL_FROM?.trim() || null;
  if (e.NODE_ENV === 'production' && (!resendApiKey || !mailFrom)) {
    throw new Error('Invalid environment configuration: RESEND_API_KEY and MAIL_FROM are required in production');
  }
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
  };
};

dotenv.config({ path: path.join(process.cwd(), '.env') });

export default loadConfig(process.env);
