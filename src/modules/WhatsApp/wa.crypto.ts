import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import config from '../../config';

// ADR 0140 §3: WhatsApp keys are stored AES-256-GCM encrypted with WA_SECRETS_KEY. Format "v1:<iv>:<tag>:<data>" (base64).

export class WaSecretsKeyMissing extends Error {
  constructor() {
    super('WA_SECRETS_KEY is not set');
  }
}

const keyOr = (key?: Buffer | null): Buffer => {
  const k = key === undefined ? config.wa.secretsKey : key;
  if (!k) throw new WaSecretsKeyMissing();
  return k;
};

export const hasSecretsKey = (): boolean => !!config.wa.secretsKey;

export const encryptSecret = (plain: string, key?: Buffer | null): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOr(key), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
};

/** Throws when the key is missing or wrong, or the text was changed. */
export const decryptSecret = (stored: string, key?: Buffer | null): string => {
  const [v, iv, tag, data] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || data === undefined) throw new Error('Unknown secret format');
  const decipher = createDecipheriv('aes-256-gcm', keyOr(key), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
};

export const last4 = (s: string): string => s.slice(-4);
