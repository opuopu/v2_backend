import { describe, expect, it, vi } from 'vitest';

// ADR 0053 (T-241): Centrifugo's allowed origins must be real https origins in production.

import { loadConfig } from '../../src/config';
import { allowedOriginsProblem, parseOrigins } from '../../src/config/origins';

// The test env (tests/setup-env.ts) plus what production needs; the origin list is set per case.
const base: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: 'production',
  RESEND_API_KEY: 'r',
  MAIL_FROM: 'Portal <no-reply@realcompany.io>',
  CENTRIFUGO_ALLOWED_ORIGINS: undefined,
  // The test env uses the fake AI provider, which production refuses (ADR 0063); AI stays off here.
  AI_PROVIDER: undefined,
  AI_API_KEY: undefined,
};

describe('allowedOriginsProblem', () => {
  it('rejects an empty list, the placeholder and http origins', () => {
    expect(allowedOriginsProblem('')).toMatch(/empty/);
    expect(allowedOriginsProblem(undefined)).toMatch(/empty/);
    expect(allowedOriginsProblem('https://portal.example.com')).toMatch(/placeholder/);
    expect(allowedOriginsProblem('https://portal.realcompany.io http://staging.realcompany.io')).toMatch(/https/);
    expect(allowedOriginsProblem('https://portal.realcompany.io/app')).toMatch(/no path/);
    expect(allowedOriginsProblem('not a url')).toMatch(/invalid/);
  });

  it('accepts real https origins, space- or comma-separated', () => {
    expect(allowedOriginsProblem('https://portal.realcompany.io')).toBeNull();
    expect(allowedOriginsProblem('https://portal.realcompany.io, https://staging.realcompany.io')).toBeNull();
    expect(parseOrigins('https://a.io  https://b.io,https://c.io')).toEqual(['https://a.io', 'https://b.io', 'https://c.io']);
  });
});

describe('API startup', () => {
  it('fails loudly in production on a bad list and starts with a real one', () => {
    expect(() => loadConfig({ ...base })).toThrow(/CENTRIFUGO_ALLOWED_ORIGINS is empty/);
    expect(() => loadConfig({ ...base, CENTRIFUGO_ALLOWED_ORIGINS: 'https://portal.example.com' })).toThrow(/placeholder/);
    expect(() => loadConfig({ ...base, CENTRIFUGO_ALLOWED_ORIGINS: 'http://portal.realcompany.io' })).toThrow(/https/);
    expect(() => loadConfig({ ...base, CENTRIFUGO_ALLOWED_ORIGINS: 'https://portal.realcompany.io' })).not.toThrow();
  });

  it('does not check outside production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'development' })).not.toThrow();
  });
});

describe('JWT secrets', () => {
  it('warns loudly but still starts when the access and refresh secrets are the same', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dev = { ...process.env };
    expect(() => loadConfig({ ...dev, JWT_REFRESH_SECRET: dev.JWT_ACCESS_SECRET })).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are the same/));
    warn.mockClear();
    loadConfig(dev);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
