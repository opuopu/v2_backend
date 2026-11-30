import bcrypt from 'bcryptjs';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0049 (T-227): only isTest accounts skip the temporary-password step, and never in production
// unless ALLOW_TEST_ACCOUNTS=true. The scripts refuse production without --i-confirm-production.

const { findUnique, updateMany, orgFindMany } = vi.hoisted(() => {
  process.env.BCRYPT_SALT_ROUND = '4';
  return { findUnique: vi.fn(), updateMany: vi.fn(), orgFindMany: vi.fn() };
});

vi.mock('../../src/lib/prisma', () => ({
  prisma: { user: { findUnique, updateMany }, orgUnit: { findMany: orgFindMany } },
}));

import app from '../../src/app';
import config from '../../src/config';
import globalErrorhandler from '../../src/middlewares/globalErrorhandler';
import { requireActor } from '../../src/middlewares/requireActor';
import { loginRateLimitStore, TEMP_PASSWORD_EXPIRED } from '../../src/modules/Auth/auth.service';
import { mustChangePasswordNow } from '../../src/lib/testAccounts';
import { environmentProblem, PRODUCTION_FLAG } from '../../scripts/test-data/testData';

const PASSWORD = 'shared test password';
const HASH = bcrypt.hashSync(PASSWORD, 4);

// As the test-data script makes them: the flag set and no expiry, so only the isTest exemption lets them in.
const dbUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'u1',
  employeeId: '19001',
  fullName: 'Ariful Islam',
  email: 'ariful.test@example.test',
  passwordHash: HASH,
  emailVerifiedAt: new Date('2026-01-01'),
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 1,
  systemRole: 'USER',
  mustChangePassword: true,
  tempPasswordExpiresAt: null,
  isTest: true,
  designation: null,
  memberships: [],
  toolPermissions: [],
  complaintManager: null,
  ...overrides,
});

const login = () => request(app).post('/api/v1/auth/login').send({ employeeId: '19001', password: PASSWORD });

const guarded = express();
guarded.get('/x', requireActor(), (_req, res) => {
  res.json({ ok: true });
});
guarded.use(globalErrorhandler);
const token = jwt.sign({ userId: 'u1', sessionVersion: 1 }, 'test_access_secret');

const saved = { env: config.NODE_ENV, allow: config.allow_test_accounts };

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset();
  orgFindMany.mockReset().mockResolvedValue([]);
  loginRateLimitStore.clear();
});

afterEach(() => {
  config.NODE_ENV = saved.env;
  config.allow_test_accounts = saved.allow;
});

describe('test accounts skip the must-change-password step', () => {
  it('lets an isTest account log in without a new password', async () => {
    findUnique.mockResolvedValue(dbUser());
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body.data.mustChangePassword).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('isTest');
  });

  it('still stops a real account with the same flags', async () => {
    findUnique.mockResolvedValue(dbUser({ isTest: false }));
    const res = await login();
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(TEMP_PASSWORD_EXPIRED);
  });

  it('still asks a real account with a valid temporary password to change it', async () => {
    findUnique.mockResolvedValue(dbUser({ isTest: false, tempPasswordExpiresAt: new Date(Date.now() + 60_000) }));
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body.data.mustChangePassword).toBe(true);
  });

  it('gives no exemption in production', async () => {
    config.NODE_ENV = 'production';
    findUnique.mockResolvedValue(dbUser());
    const res = await login();
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(TEMP_PASSWORD_EXPIRED);
  });

  it('gives the exemption in production only with ALLOW_TEST_ACCOUNTS=true', async () => {
    config.NODE_ENV = 'production';
    config.allow_test_accounts = true;
    findUnique.mockResolvedValue(dbUser());
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body.data.mustChangePassword).toBe(false);
  });

  it('requireActor lets an isTest account through and stops a real one', async () => {
    findUnique.mockResolvedValue(dbUser());
    expect((await request(guarded).get('/x').set('Authorization', token)).status).toBe(200);

    findUnique.mockResolvedValue(dbUser({ isTest: false }));
    const real = await request(guarded).get('/x').set('Authorization', token);
    expect(real.status).toBe(403);

    config.NODE_ENV = 'production';
    findUnique.mockResolvedValue(dbUser());
    expect((await request(guarded).get('/x').set('Authorization', token)).status).toBe(403);
  });

  it('mustChangePasswordNow covers every combination', () => {
    expect(mustChangePasswordNow({ mustChangePassword: false, isTest: false })).toBe(false);
    expect(mustChangePasswordNow({ mustChangePassword: true })).toBe(true);
    expect(mustChangePasswordNow({ mustChangePassword: true, isTest: null })).toBe(true);
    expect(mustChangePasswordNow({ mustChangePassword: true, isTest: true })).toBe(false);
    config.NODE_ENV = 'production';
    expect(mustChangePasswordNow({ mustChangePassword: true, isTest: true })).toBe(true);
  });
});

describe('test-data scripts refuse production', () => {
  it('refuses NODE_ENV=production without the flag', () => {
    expect(environmentProblem({ NODE_ENV: 'production' }, [])).toMatch(/Refusing/);
    expect(environmentProblem({ NODE_ENV: 'production' }, ['--apply'])).toMatch(/Refusing/);
  });

  it('runs with the flag in production, and anywhere else', () => {
    expect(environmentProblem({ NODE_ENV: 'production' }, [PRODUCTION_FLAG])).toBeNull();
    expect(environmentProblem({ NODE_ENV: 'development' }, [])).toBeNull();
    expect(environmentProblem({}, [])).toBeNull();
  });
});
