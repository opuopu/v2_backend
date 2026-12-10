import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';
import AppError from '../errors/AppError';

// T-337: the switches that hide whole features without deleting them. Both are off unless the variable is "true".
//
//   clientUpdates  FEATURE_CLIENT_UPDATES: the Client update due reminders (job, timers, boxes, counts, notices) and
//                  the "Sent to client" and "Mark client updated" buttons.
//   ai             FEATURE_AI: every AI draft, summary and check, and the handover note queueing.
//   dailyLog       FEATURE_DAILY_LOG (T-338 / ADR 0072): the Daily log post type, Add log, No log today and the progress
//                  bars. Off, Start work or the first member post moves an order from To do to In progress.
//
// The frontend reads them from GET /auth/me/access (`features`), so this file is the one source. Turning a flag on
// brings the feature back with no other change.

const flag = z
  .string()
  .optional()
  .transform((v) => (v ?? '').trim().toLowerCase())
  .refine((v) => v === '' || v === 'true' || v === 'false', { message: 'must be true, false or empty' })
  .transform((v) => v === 'true');

const featuresSchema = z.object({
  FEATURE_CLIENT_UPDATES: flag,
  FEATURE_AI: flag,
  FEATURE_DAILY_LOG: flag,
});

export type Features = { clientUpdates: boolean; ai: boolean; dailyLog: boolean };

export const loadFeatures = (env: NodeJS.ProcessEnv): Features => {
  const parsed = featuresSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return { clientUpdates: parsed.data.FEATURE_CLIENT_UPDATES, ai: parsed.data.FEATURE_AI, dailyLog: parsed.data.FEATURE_DAILY_LOG };
};

dotenv.config({ path: path.join(process.cwd(), '.env') });

/** The live switches. Read them at call time (`features.ai`), never copy them, so tests can flip them. */
export const features: Features = loadFeatures(process.env);

/** The error code an endpoint answers with while its feature is off. */
export const FEATURE_OFF = 'FEATURE_OFF';

export const FEATURE_OFF_MESSAGE: Record<keyof Features, string> = {
  clientUpdates: 'Client updates are turned off.',
  ai: 'AI is turned off.',
  dailyLog: 'Daily log is turned off.',
};

/** Throws 403 FEATURE_OFF while the feature is off. */
export const requireFeature = (name: keyof Features) => {
  if (!features[name]) throw new AppError(403, FEATURE_OFF_MESSAGE[name], '', FEATURE_OFF);
};
