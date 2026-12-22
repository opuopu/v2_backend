import bcrypt from 'bcryptjs';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

// ADR 0111: the web app (portal.<domain>) calls the API on its own subdomain (api.<domain>), and the browser
// connects to Centrifugo on ws.<domain>. Production settings, as on the server.
const PORTAL = 'https://portal.sparktech.agency';
const { findUnique, updateMany } = vi.hoisted(() => {
  process.env.NODE_ENV = 'production';
  process.env.CORS_ORIGINS = 'https://portal.sparktech.agency';
  process.env.APP_URL = 'https://portal.sparktech.agency';
  process.env.CENTRIFUGO_ALLOWED_ORIGINS = 'https://portal.sparktech.agency';
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.MAIL_FROM = 'Portal <noreply@portal.test>';
  process.env.TRUST_PROXY = '1';
  // The test setup turns on the fake bot provider, which production refuses.
  delete process.env.AI_PROVIDER;
  delete process.env.AI_API_KEY;
  return { findUnique: vi.fn(), updateMany: vi.fn() };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: { user: { findUnique, updateMany } } }));

import app from '../../src/app';
import { allowedOriginsProblem } from '../../src/config/origins';

const PASSWORD = 'correct horse battery';
const user = {
  id: 'u1',
  employeeId: 'E100',
  fullName: 'Test Person',
  email: 'person@example.com',
  passwordHash: bcrypt.hashSync(PASSWORD, 4),
  emailVerifiedAt: new Date('2026-01-01'),
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 1,
  designation: { name: 'Developer' },
  memberships: [],
};

describe('web app and API on different subdomains', () => {
  it('answers the preflight for the portal origin with credentials allowed', async () => {
    const res = await request(app)
      .options('/api/v1/auth/refresh')
      .set('Origin', PORTAL)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(PORTAL);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('gives no CORS access to another origin', async () => {
    const res = await request(app).options('/api/v1/auth/refresh').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets a Secure, HttpOnly, SameSite=Strict refresh cookie for the API host only', async () => {
    findUnique.mockResolvedValue(user);
    updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', PORTAL)
      .set('X-Forwarded-For', '10.0.0.9')
      .send({ employeeId: 'E100', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(PORTAL);
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('refreshToken='));
    expect(cookie).toBeDefined();
    // portal.<domain> and api.<domain> are the same site, so a Strict cookie still goes with the credentialed fetch.
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Strict/i);
    expect(cookie).toMatch(/;\s*Path=\/api\/v1\/auth/i);
    // No Domain attribute: the cookie stays on the API host and is not shared with other subdomains.
    expect(cookie).not.toMatch(/;\s*Domain=/i);
  });

  it('accepts the portal origin for Centrifugo', () => {
    expect(allowedOriginsProblem(PORTAL)).toBeNull();
  });
});
