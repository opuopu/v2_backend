import { prisma } from '../../lib/prisma';
import { decryptSecret } from './wa.crypto';

// ADR 0140 §3/§11: the one wa_config row (id = 1), created on first use. Secrets are decrypted only here and never logged.

export const WA_CONFIG_ID = 1;

export const getWaConfigRow = () => prisma.waConfig.upsert({ where: { id: WA_CONFIG_ID }, create: { id: WA_CONFIG_ID }, update: {} });

export type WaCredentials = { accessToken: string; phoneNumberId: string; wabaId: string | null };

const open = (enc: string | null): string | null => {
  if (!enc) return null;
  try {
    return decryptSecret(enc);
  } catch {
    return null;
  }
};

/** The keys to call Graph with, or null when WhatsApp is not set up (or WA_SECRETS_KEY is missing). */
export const loadWaCredentials = async (): Promise<WaCredentials | null> => {
  const row = await prisma.waConfig.findUnique({ where: { id: WA_CONFIG_ID } });
  const accessToken = open(row?.accessTokenEnc ?? null);
  if (!row || !accessToken || !row.phoneNumberId) return null;
  return { accessToken, phoneNumberId: row.phoneNumberId, wabaId: row.wabaId };
};

/** The app secret for X-Hub-Signature-256, or null. */
export const loadAppSecret = async (): Promise<string | null> => {
  const row = await prisma.waConfig.findUnique({ where: { id: WA_CONFIG_ID }, select: { appSecretEnc: true } });
  return open(row?.appSecretEnc ?? null);
};

/** The webhook verify token, or null. */
export const loadVerifyToken = async (): Promise<string | null> => {
  const row = await prisma.waConfig.findUnique({ where: { id: WA_CONFIG_ID }, select: { verifyTokenEnc: true } });
  return open(row?.verifyTokenEnc ?? null);
};
