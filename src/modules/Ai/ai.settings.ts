import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import config from '../../config';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { getAiProvider } from './ai.provider';

// ADR 0063 §2, §3, §7: the switch, the daily spend cap (Asia/Dhaka day) and the free-key refusal in production.

export const AI_ENABLED_KEY = 'ai.enabled';
export const AI_CAP_KEY = 'ai.dailyCapUsd';
export const AI_ENABLED_DEFAULT = false;
export const AI_CAP_DEFAULT = 2;
export const AI_CAP_MAX = 1000;

type Db = Pick<Prisma.TransactionClient, 'appSetting' | 'aiCall'>;

export type AiSettings = { enabled: boolean; dailyCapUsd: number };

const validCap = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= AI_CAP_MAX;

/** Both settings; a missing or broken value falls back to off and 2 USD. */
export const readAiSettings = async (db: Db = prisma): Promise<AiSettings> => {
  const rows = await db.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } }, select: { key: true, value: true } });
  const v = new Map(rows.map((r) => [r.key, r.value as unknown]));
  const enabled = v.get(AI_ENABLED_KEY);
  const cap = v.get(AI_CAP_KEY);
  return { enabled: typeof enabled === 'boolean' ? enabled : AI_ENABLED_DEFAULT, dailyCapUsd: validCap(cap) ? cap : AI_CAP_DEFAULT };
};

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/** Midnight in Asia/Dhaka (UTC+6, no daylight saving) at the start of `now`'s day. */
export const dhakaDayStart = (now: Date = new Date()): Date => {
  const local = new Date(now.getTime() + DHAKA_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - DHAKA_OFFSET_MS);
};

/** Today's AI spend in USD, every user together. */
export const spentTodayUsd = async (db: Db = prisma, now: Date = new Date()): Promise<number> => {
  const r = await db.aiCall.aggregate({ where: { createdAt: { gte: dhakaDayStart(now) } }, _sum: { costUsd: true } });
  return r._sum.costUsd ? Number(r._sum.costUsd) : 0;
};

export type AiBlock = 'NOT_SET_UP' | 'REFUSED' | 'OFF' | 'CAPPED';
export type GateResult = { ok: true } | { ok: false; block: AiBlock; message: string };

export const AI_MESSAGES: Record<AiBlock, string> = {
  NOT_SET_UP: 'AI is not set up.',
  REFUSED: 'AI is not available here yet. Ask the Super Admin.',
  OFF: 'AI is switched off.',
  CAPPED: 'AI is paused for today.',
};
const HTTP: Record<AiBlock, number> = { NOT_SET_UP: 503, REFUSED: 403, OFF: 403, CAPPED: 429 };

export type GateInput = { setUp: boolean; nodeEnv: string; keyTier: 'free' | 'paid'; enabled: boolean; capUsd: number; spentUsd: number; provider?: string | null };

/**
 * ADR 0141: Groq does not train on API data (Zero Data Retention is on in its console), so its free tier is allowed in
 * production. Every other provider (Gemini) still needs a paid key there (ADR 0063 §2). AI_KEY_TIER is the Gemini key's tier.
 */
export const refusedInProduction = (nodeEnv: string, provider: string | null | undefined, keyTier: 'free' | 'paid'): boolean =>
  nodeEnv === 'production' && provider !== 'groq' && keyTier !== 'paid';

/** Pure: may an AI call go out now? Order: set up, key tier, switch, cap. */
export const aiGate = (i: GateInput): GateResult => {
  const block = (b: AiBlock): GateResult => ({ ok: false, block: b, message: AI_MESSAGES[b] });
  if (!i.setUp) return block('NOT_SET_UP');
  // ADR 0063 §2: on the free tier Google may use prompts to improve its products; client data must not go there.
  if (refusedInProduction(i.nodeEnv, i.provider, i.keyTier)) return block('REFUSED');
  if (!i.enabled) return block('OFF');
  if (i.spentUsd >= i.capUsd) return block('CAPPED');
  return { ok: true };
};

/** The gate with today's settings and spend. */
export const checkAiGate = async (db: Db = prisma, now: Date = new Date()): Promise<GateResult & { settings: AiSettings; spentUsd: number }> => {
  const [settings, spentUsd] = await Promise.all([readAiSettings(db), spentTodayUsd(db, now)]);
  const gate = aiGate({ setUp: getAiProvider() !== null, nodeEnv: config.NODE_ENV, keyTier: config.ai.keyTier, provider: config.ai.provider, enabled: settings.enabled, capUsd: settings.dailyCapUsd, spentUsd });
  return { ...gate, settings, spentUsd };
};

export const gateError = (block: AiBlock): AppError => new AppError(HTTP[block], AI_MESSAGES[block], '', `AI_${block}`);

// ───────────────────────── Super Admin API ─────────────────────────

export const AI_SETTINGS_FORBIDDEN = 'You cannot do this. Ask your Lead.';
export const BAD_AI_SETTINGS = `Send enabled (true or false) and/or dailyCapUsd (0 to ${AI_CAP_MAX}).`;

export const updateAiSettingsSchema = z
  .object({ enabled: z.boolean().optional(), dailyCapUsd: z.number().min(0).max(AI_CAP_MAX).optional() })
  .strict()
  .refine((b) => b.enabled !== undefined || b.dailyCapUsd !== undefined);
export type UpdateAiSettingsInput = z.infer<typeof updateAiSettingsSchema>;

export const requireAiAdmin = (actor: Actor): void => {
  if (actor.systemRole !== 'SUPER_ADMIN') throw new AppError(403, AI_SETTINGS_FORBIDDEN);
};

/** Never the key: only whether one is set and which tier it is. */
const view = (settings: AiSettings, spentUsd: number) => ({
  ...settings,
  spentTodayUsd: spentUsd,
  setUp: getAiProvider() !== null,
  model: config.ai.model,
  keyTier: config.ai.keyTier,
  refusedHere: refusedInProduction(config.NODE_ENV, config.ai.provider, config.ai.keyTier),
});

export const getAiSettings = async (actor: Actor) => {
  requireAiAdmin(actor);
  const [settings, spent] = await Promise.all([readAiSettings(), spentTodayUsd()]);
  return view(settings, spent);
};

/** Super Admin only. Each changed key writes an APP_SETTING audit row. */
export const updateAiSettings = async (actor: Actor, input: UpdateAiSettingsInput) => {
  requireAiAdmin(actor);
  const after = await prisma.$transaction(async (tx) => {
    const before = await readAiSettings(tx);
    const changes: [string, unknown, boolean | number][] = [];
    if (input.enabled !== undefined) changes.push([AI_ENABLED_KEY, before.enabled, input.enabled]);
    if (input.dailyCapUsd !== undefined) changes.push([AI_CAP_KEY, before.dailyCapUsd, Math.round(input.dailyCapUsd * 100) / 100]);
    for (const [key, old, value] of changes) {
      await tx.appSetting.upsert({ where: { key }, create: { key, value, updatedById: actor.id }, update: { value, updatedById: actor.id } });
      if (old !== value) await writeAudit(tx, { entity: 'APP_SETTING', entityId: key, action: 'UPDATE', actorId: actor.id, changes: { value: [old as never, value] } });
    }
    return readAiSettings(tx);
  });
  return view(after, await spentTodayUsd());
};

/** What any signed-in person may know: whether AI buttons show, and why not. */
export const getAiStatus = async () => {
  const gate = await checkAiGate();
  return gate.ok ? { available: true, reason: null, message: null } : { available: false, reason: gate.block, message: gate.message };
};
