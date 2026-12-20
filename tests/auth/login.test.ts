import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// One proxy hop, so X-Forwarded-For sets req.ip and the per-IP and per-account limits can be told apart.
const { findUnique, updateMany } = vi.hoisted(() => {
  process.env.TRUST_PROXY = '1';
  return { findUnique: vi.fn(), updateMany: vi.fn() };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: { user: { findUnique, updateMany } } }));

import app from '../../src/app';
import { loginRateLimitStore } from '../../src/modules/Auth/auth.service';
import { createRateLimiter, MemoryRateLimitStore } from '../../src/lib/rateLimiter';

const PASSWORD = 'correct horse battery';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const EMAIL = 'person@example.com';

const dbUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'u1',
  employeeId: 'E100',
  fullName: 'Test Person',
  email: EMAIL,
  passwordHash: HASH,
  emailVerifiedAt: new Date('2026-01-01'),
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 2,
  designation: { name: 'Developer' },
  memberships: [{ unit: { name: 'Team A', type: 'TEAM', parent: { name: 'Operation', type: 'DEPARTMENT', parent: null } } }],
  ...overrides,
});

const login = (body: unknown, ip = '10.0.0.1') =>
  request(app).post('/api/v1/auth/login').set('X-Forwarded-For', ip).send(body as object);

const refreshCookieFrom = (res: request.Response): string => {
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const cookie = cookies.find((c) => c.startsWith('refreshToken='));
  if (!cookie) throw new Error('no refresh cookie');
  return cookie.split(';')[0];
};

const noPrivateFields = (res: request.Response) => {
  const text = JSON.stringify(res.body);
  expect(text).not.toContain('passwordHash');
  expect(text).not.toContain(HASH);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toMatch(/"email"/i);
};

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset();
  loginRateLimitStore.clear();
});

describe('POST /auth/login', () => {
  it('logs in with employee ID and password and returns only safe fields', async () => {
    findUnique.mockResolvedValue(dbUser());
    const res = await login({ employeeId: 'E100', password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.data.user).toEqual({
      id: 'u1',
      name: 'Test Person',
      employeeId: 'E100',
      designation: 'Developer',
      teamName: 'Team A',
      serviceLineName: null,
      departmentName: 'Operation',
    });
    const decoded = jwt.verify(res.body.data.accessToken, 'test_access_secret') as Record<string, unknown>;
    expect(decoded).toMatchObject({ userId: 'u1', sessionVersion: 2 });
    const cookie = ([] as string[]).concat(res.headers['set-cookie']).join(';');
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
    noPrivateFields(res);
  });

  it('gives the identical response on every failure path', async () => {
    const cases: Array<[string, unknown, unknown]> = [
      ['unknown account', null, { employeeId: 'NOPE', password: PASSWORD }],
      ['wrong password', dbUser(), { employeeId: 'E100', password: 'wrong' }],
      ['unverified email', dbUser({ emailVerifiedAt: null }), { employeeId: 'E100', password: PASSWORD }],
      ['blocked', dbUser({ accountStatus: 'BLOCKED' }), { employeeId: 'E100', password: PASSWORD }],
      ['invited, no password', dbUser({ accountStatus: 'INVITED', passwordHash: null }), { employeeId: 'E100', password: PASSWORD }],
      ['deleted', dbUser({ deletedAt: new Date() }), { employeeId: 'E100', password: PASSWORD }],
      ['malformed body', null, { employeeId: '' }],
    ];

    const responses = [];
    for (const [, row, body] of cases) {
      loginRateLimitStore.clear();
      findUnique.mockResolvedValue(row);
      const res = await login(body);
      responses.push({ status: res.status, body: res.body });
      noPrivateFields(res);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    expect(responses[0].status).toBe(401);
    expect(responses[0].body.message).toBe('Invalid employee ID or password');
    for (const r of responses) expect(r).toEqual(responses[0]);
  });

  // The mocked prisma has no $queryRaw, so these also prove the in-process fallback (ADR 0015):
  // with the shared store failing, login still counts attempts and checks the password.
  it('refuses the sixth attempt in 15 minutes for the same employee and IP', async () => {
    findUnique.mockResolvedValue(dbUser());
    for (let i = 0; i < 5; i += 1) {
      const res = await login({ employeeId: 'E100', password: 'wrong' }, '10.0.1.1');
      expect(res.status).toBe(401);
    }
    const sixth = await login({ employeeId: 'E100', password: PASSWORD }, '10.0.1.1');
    expect(sixth.status).toBe(429);
    expect(sixth.body.message).toBe('Too many login attempts. Try again later.');
    noPrivateFields(sixth);
  });

  it('does not block a different employee on the same IP', async () => {
    findUnique.mockResolvedValue(null);
    for (let i = 0; i < 6; i += 1) await login({ employeeId: 'X1', password: 'wrong' }, '10.0.2.1');
    expect((await login({ employeeId: 'X1', password: 'wrong' }, '10.0.2.1')).status).toBe(429);

    findUnique.mockResolvedValue(dbUser());
    const colleague = await login({ employeeId: 'E100', password: PASSWORD }, '10.0.2.1');
    expect(colleague.status).toBe(200);
  });

  it('caps one employee ID at 20 failures across all IPs', async () => {
    findUnique.mockResolvedValue(dbUser());
    for (let i = 0; i < 20; i += 1) {
      const res = await login({ employeeId: 'E100', password: 'wrong' }, `10.0.3.${i}`);
      expect(res.status).toBe(401);
    }
    const fresh = await login({ employeeId: 'E100', password: PASSWORD }, '10.0.3.200');
    expect(fresh.status).toBe(429);
  });

  it('a success clears the employee+IP counter but not the per-ID failures', async () => {
    findUnique.mockResolvedValue(dbUser());
    for (let i = 0; i < 4; i += 1) await login({ employeeId: 'E100', password: 'wrong' }, '10.0.4.1');
    expect((await login({ employeeId: 'E100', password: PASSWORD }, '10.0.4.1')).status).toBe(200);
    // The pair counter starts again: five more failures are allowed from this IP.
    for (let i = 0; i < 5; i += 1) {
      expect((await login({ employeeId: 'E100', password: 'wrong' }, '10.0.4.1')).status).toBe(401);
    }
    expect((await login({ employeeId: 'E100', password: 'wrong' }, '10.0.4.1')).status).toBe(429);

    // Per ID: 4 + 5 failures counted (+1 refused). Ten more from other IPs reach the cap of 20.
    for (let i = 0; i < 10; i += 1) await login({ employeeId: 'E100', password: 'wrong' }, `10.0.5.${i}`);
    expect((await login({ employeeId: 'E100', password: PASSWORD }, '10.0.5.200')).status).toBe(429);
  });

  it('gives the same 401 and 429 for an unknown account as for a wrong password', async () => {
    findUnique.mockResolvedValue(null);
    const ghostFail = await login({ employeeId: 'GHOST', password: 'x' }, '10.0.6.1');
    for (let i = 0; i < 5; i += 1) await login({ employeeId: 'GHOST', password: 'x' }, '10.0.6.1');
    const ghost = await login({ employeeId: 'GHOST', password: 'x' }, '10.0.6.1');

    loginRateLimitStore.clear();
    findUnique.mockResolvedValue(dbUser());
    const realFail = await login({ employeeId: 'E100', password: 'x' }, '10.0.6.1');
    for (let i = 0; i < 5; i += 1) await login({ employeeId: 'E100', password: 'x' }, '10.0.6.1');
    const real = await login({ employeeId: 'E100', password: 'x' }, '10.0.6.1');

    expect(ghostFail.status).toBe(401);
    expect({ status: realFail.status, body: realFail.body }).toEqual({ status: ghostFail.status, body: ghostFail.body });
    expect(ghost.status).toBe(429);
    expect({ status: real.status, body: real.body }).toEqual({ status: ghost.status, body: ghost.body });
  });
});

describe('rate limiter window', () => {
  it('allows five per window and resets after 15 minutes', async () => {
    let now = 0;
    const clock = () => now;
    const limiter = createRateLimiter(new MemoryRateLimitStore(clock), { max: 5, windowMs: 15 * 60 * 1000 }, clock);
    for (let i = 0; i < 5; i += 1) expect((await limiter.consume('k')).allowed).toBe(true);
    expect((await limiter.consume('k')).allowed).toBe(false);
    now = 15 * 60 * 1000;
    expect((await limiter.consume('k')).allowed).toBe(true);
  });
});

describe('POST /auth/refresh and /auth/logout', () => {
  const loginCookie = async () => {
    findUnique.mockResolvedValue(dbUser());
    const res = await login({ employeeId: 'E100', password: PASSWORD });
    return refreshCookieFrom(res);
  };

  it('issues a new access token while the session version matches', async () => {
    const cookie = await loginCookie();
    findUnique.mockResolvedValue(dbUser());
    const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(res.status).toBe(200);
    const decoded = jwt.verify(res.body.data.accessToken, 'test_access_secret') as Record<string, unknown>;
    expect(decoded).toMatchObject({ userId: 'u1', sessionVersion: 2 });
    noPrivateFields(res);
  });

  it('refuses a token with an old session version', async () => {
    const cookie = await loginCookie();
    findUnique.mockResolvedValue(dbUser({ sessionVersion: 3 }));
    const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
  });

  it('refuses refresh for a blocked or deleted user', async () => {
    const cookie = await loginCookie();
    for (const row of [dbUser({ accountStatus: 'BLOCKED' }), dbUser({ deletedAt: new Date() })]) {
      findUnique.mockResolvedValue(row);
      const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
      expect(res.status).toBe(401);
    }
  });

  it('refuses an access token used as a refresh token', async () => {
    const access = jwt.sign({ userId: 'u1', sessionVersion: 2 }, 'test_refresh_secret');
    findUnique.mockResolvedValue(dbUser());
    const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${access}`);
    expect(res.status).toBe(401);
  });

  it('logout raises the session version and clears the cookie', async () => {
    const cookie = await loginCookie();
    updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app).post('/api/v1/auth/logout').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', sessionVersion: 2 },
      data: { sessionVersion: { increment: 1 } },
    });
    expect(([] as string[]).concat(res.headers['set-cookie']).join(';')).toMatch(/refreshToken=;/);
    noPrivateFields(res);

    findUnique.mockResolvedValue(dbUser({ sessionVersion: 3 }));
    const after = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(after.status).toBe(401);
  });
});
