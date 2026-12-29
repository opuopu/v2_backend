import { createHmac, randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, WA_GRAPH_DEFAULT_BASE } from '../../src/config';
import { decryptSecret, encryptSecret } from '../../src/modules/WhatsApp/wa.crypto';
import { isRetryable, waFailReason, WA_UNDELIVERABLE_CODES } from '../../src/modules/WhatsApp/wa.errors';
import { nextSendStatus } from '../../src/modules/WhatsApp/wa.inbound';
import { dcFileProblem as waFileProblem, DC_FILE_LIMITS, DC_TEXT_MAX as WA_TEXT_MAX } from '../../src/modules/DirectClient/dc.limits';
import { templateParameters } from '../../src/modules/WhatsApp/wa.outbound';
import { templateVariables } from '../../src/modules/WhatsApp/wa.templates';
import { validSignature } from '../../src/modules/WhatsApp/wa.webhook';

// ADR 0140 §3, §8, §9: the pure parts of the WhatsApp module.

describe('WhatsApp secrets (AES-256-GCM)', () => {
  const key = randomBytes(32);
  it('round-trips and never stores the plain text', () => {
    const enc = encryptSecret('EAAG-secret-token-1234', key);
    expect(enc).not.toContain('EAAG');
    expect(decryptSecret(enc, key)).toBe('EAAG-secret-token-1234');
    expect(encryptSecret('same', key)).not.toBe(encryptSecret('same', key));
  });
  it('refuses a changed text or the wrong key', () => {
    const enc = encryptSecret('abc', key);
    const parts = enc.split(':');
    parts[3] = Buffer.from('xyz').toString('base64');
    expect(() => decryptSecret(parts.join(':'), key)).toThrow();
    expect(() => decryptSecret(enc, randomBytes(32))).toThrow();
  });
  it('refuses to work without a key', () => {
    expect(() => encryptSecret('abc', null)).toThrow(/WA_SECRETS_KEY/);
  });
});

describe('config: WA_SECRETS_KEY and WA_GRAPH_BASE are optional', () => {
  const base = { ...process.env, WA_SECRETS_KEY: '', WA_GRAPH_BASE: '' };
  it('starts without them, with the current Graph version', () => {
    const c = loadConfig(base);
    expect(c.wa.secretsKey).toBeNull();
    expect(c.wa.graphBase).toBe(WA_GRAPH_DEFAULT_BASE);
    expect(WA_GRAPH_DEFAULT_BASE).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.0$/);
  });
  it('reads a 32-byte key and refuses a wrong one', () => {
    expect(loadConfig({ ...base, WA_SECRETS_KEY: randomBytes(32).toString('base64') }).wa.secretsKey).toHaveLength(32);
    expect(() => loadConfig({ ...base, WA_SECRETS_KEY: randomBytes(16).toString('base64') })).toThrow(/WA_SECRETS_KEY/);
  });
});

describe('X-Hub-Signature-256', () => {
  const raw = Buffer.from('{"entry":[]}');
  const sig = `sha256=${createHmac('sha256', 'app-secret').update(raw).digest('hex')}`;
  it('accepts the right signature only', () => {
    expect(validSignature(raw, sig, 'app-secret')).toBe(true);
    expect(validSignature(raw, sig, 'other-secret')).toBe(false);
    expect(validSignature(Buffer.from('{"entry":[1]}'), sig, 'app-secret')).toBe(false);
    expect(validSignature(raw, undefined, 'app-secret')).toBe(false);
    expect(validSignature(raw, 'sha1=abc', 'app-secret')).toBe(false);
  });
});

describe('send status moves forward only', () => {
  it('QUEUED < SENT < DELIVERED < READ; FAILED only from QUEUED or SENT', () => {
    expect(nextSendStatus('QUEUED', 'SENT')).toBe('SENT');
    expect(nextSendStatus('SENT', 'READ')).toBe('READ');
    expect(nextSendStatus('READ', 'DELIVERED')).toBeNull();
    expect(nextSendStatus('DELIVERED', 'DELIVERED')).toBeNull();
    expect(nextSendStatus('SENT', 'FAILED')).toBe('FAILED');
    expect(nextSendStatus('DELIVERED', 'FAILED')).toBeNull();
    expect(nextSendStatus('FAILED', 'READ')).toBeNull();
    expect(nextSendStatus(null, 'SENT')).toBeNull();
  });
});

describe('errors and limits', () => {
  it('131026 is undeliverable; rate limits retry, final codes do not', () => {
    expect(WA_UNDELIVERABLE_CODES.has(131026)).toBe(true);
    expect(isRetryable(null, null)).toBe(true);
    expect(isRetryable(500, null)).toBe(true);
    expect(isRetryable(400, 131056)).toBe(true);
    expect(isRetryable(400, 131026)).toBe(false);
    expect(isRetryable(400, 100)).toBe(false);
    expect(waFailReason(131047)).toMatch(/window is closed/);
    expect(waFailReason(null, 'Meta text')).toBe('Meta text');
  });
  it('file limits follow Meta (image 5 MB, video 16 MB, document 100 MB)', () => {
    expect(WA_TEXT_MAX).toBe(4096);
    expect(waFileProblem('image/png', 5 * 1024 * 1024)).toBeNull();
    expect(waFileProblem('image/png', 5 * 1024 * 1024 + 1)).toMatch(/5 MB/);
    expect(waFileProblem('video/mp4', 17 * 1024 * 1024)).toMatch(/16 MB/);
    expect(waFileProblem('application/pdf', 90 * 1024 * 1024)).toBeNull();
    expect(waFileProblem('application/zip', 10)).toMatch(/file type/);
    expect(waFileProblem('audio/ogg; codecs=opus', 1000)).toBeNull();
    expect(waFileProblem('image/webp', 1000)).toBeNull();
    expect(waFileProblem('image/png', 0)).toMatch(/empty/);
    expect(DC_FILE_LIMITS.length).toBeGreaterThan(10);
  });
});

describe('templates', () => {
  it('reads placeholders in order and builds positional or named parameters', () => {
    expect(templateVariables('Hi {{1}}, your order {{2}} ({{1}})')).toEqual(['1', '2']);
    expect(templateVariables('Hi {{ name }}, see {{project}}')).toEqual(['name', 'project']);
    expect(templateParameters(['1', '2'], { '1': 'Rahim', '2': 'Website' })).toEqual([
      { type: 'text', text: 'Rahim' },
      { type: 'text', text: 'Website' },
    ]);
    expect(templateParameters(['name'], { name: 'Rahim' })).toEqual([{ type: 'text', parameter_name: 'name', text: 'Rahim' }]);
  });
});
