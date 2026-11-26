import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the Prisma calls of login, reset, password change and email change.
const { db, fake } = vi.hoisted(() => {
  process.env.BCRYPT_SALT_ROUND = '4';
  type Row = Record<string, any>;
  const db = { users: [] as Row[], tokens: [] as Row[], audits: [] as Row[] };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !(v instanceof Date) && 'gt' in v) return row[k] > v.gt;
      return row[k] === v;
    });
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
    }
  };
  const userView = (u: Row) => ({ ...u, designation: null, memberships: [] });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => matches(x, where));
        return u ? userView(u) : null;
      },
      update: async ({ where, data }: Row) => {
        const u = db.users.find((x) => x.id === where.id)!;
        apply(u, data);
        return { id: u.id };
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = db.users.filter((u) => matches(u, where));
        rows.forEach((u) => apply(u, data));
        return { count: rows.length };
      },
    },
    authToken: {
      create: async ({ data }: Row) => {
        const row = { id: id(), usedAt: null, ...data };
        db.tokens.push(row);
        return { id: row.id };
      },
      findUnique: async ({ where }: Row) => db.tokens.find((t) => matches(t, where)) ?? null,
      updateMany: async ({ where, data }: Row) => {
        const rows = db.tokens.filter((t) => matches(t, where));
        rows.forEach((t) => Object.assign(t, data));
        return { count: rows.length };
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push({ id: id(), ...data });
        return { id: 'a' };
      },
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => {
      const snapshot = structuredClone(db);
      try {
        return await fn(fake);
      } catch (err) {
        Object.assign(db, snapshot);
        throw err;
      }
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { setMailer, type MailMessage } from '../../src/lib/mailer';
import { accountRateLimitStore, loginRateLimitStore } from '../../src/modules/Auth/auth.service';

const USER = '30000000-0000-4000-8000-000000000001';
const OTHER = '30000000-0000-4000-8000-000000000002';
const PASSWORD = 'old password 1';

let sent: MailMessage[] = [];

const tokenFromMail = (m: MailMessage): string => {
  const match = m.text.match(/#token=([A-Za-z0-9_-]+)/);
  if (!match) throw new Error('no token in mail');
  return match[1];
};

const login = async (employeeId = 'E1', password = PASSWORD) => {
  const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
  const cookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0];
  return { res, accessToken: res.body.data?.accessToken as string, cookie: cookie ?? '' };
};

const refresh = (cookie: string) => request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
const resetRequest = (email: string, ip = '1.1.1.1') =>
  request(app).post('/api/v1/auth/password-reset/request').set('X-Forwarded-For', ip).send({ email });
const resetConfirm = (token: string, password = 'brand new password') =>
  request(app).post('/api/v1/auth/password-reset/confirm').send({ token, password });
const changePassword = (accessToken: string, currentPassword = PASSWORD, newPassword = 'brand new password') =>
  request(app)
    .post('/api/v1/auth/password/change')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ currentPassword, newPassword });
const emailChange = (accessToken: string, newEmail: string, currentPassword = PASSWORD) =>
  request(app)
    .post('/api/v1/auth/email-change/request')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ newEmail, currentPassword });
const emailConfirm = (token: string) => request(app).post('/api/v1/auth/email-change/confirm').send({ token });

const user = (id: string, employeeId: string, passwordHash: string) => ({
  id,
  employeeId,
  fullName: employeeId,
  email: `${employeeId.toLowerCase()}@example.com`,
  passwordHash,
  emailVerifiedAt: new Date(),
  systemRole: 'USER',
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});

let hash: string;

beforeEach(async () => {
  hash ??= await bcrypt.hash(PASSWORD, 4);
  accountRateLimitStore.clear();
  loginRateLimitStore.clear();
  sent = [];
  setMailer({ send: async (m) => void sent.push(m) });
  db.users = [user(USER, 'E1', hash), user(OTHER, 'E2', hash)];
  db.tokens = [];
  db.audits = [];
});

describe('password reset request', () => {
  it('gives unknown and known accounts the same response', async () => {
    const known = await resetRequest('e1@example.com');
    const unknown = await resetRequest('nobody@example.com');
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('e1@example.com');
    const raw = tokenFromMail(sent[0]);
    expect(db.tokens).toHaveLength(1);
    expect(db.tokens[0].tokenHash).toBe(crypto.createHash('sha256').update(raw).digest('hex'));
    expect(JSON.stringify(db)).not.toContain(raw);
    const ttl = db.tokens[0].expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(15 * 60 * 1000 - 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it('gives a blocked account the same response and sends nothing', async () => {
    db.users[0].accountStatus = 'BLOCKED';
    const res = await resetRequest('e1@example.com');
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
  });

  it('limits requests to 5 per 15 minutes per account', async () => {
    for (let i = 0; i < 5; i += 1) expect((await resetRequest('e1@example.com', `9.9.9.${i}`)).status).toBe(200);
    expect((await resetRequest('e1@example.com', '9.9.9.99')).status).toBe(429);
  });
});

describe('password reset confirm', () => {
  const getResetToken = async () => {
    await resetRequest('e1@example.com');
    return tokenFromMail(sent[sent.length - 1]);
  };

  it('sets the password and ends open sessions', async () => {
    const session = await login();
    const token = await getResetToken();
    expect((await resetConfirm(token)).status).toBe(200);
    expect(await bcrypt.compare('brand new password', db.users[0].passwordHash)).toBe(true);
    expect((await refresh(session.cookie)).status).toBe(401);
  });

  it('refuses a reused link', async () => {
    const token = await getResetToken();
    expect((await resetConfirm(token)).status).toBe(200);
    const again = await resetConfirm(token, 'another password');
    expect(again.status).toBe(400);
    expect(again.body.message).toBe('This reset link is invalid or has expired');
    expect(await bcrypt.compare('brand new password', db.users[0].passwordHash)).toBe(true);
  });

  it('refuses an expired link', async () => {
    const token = await getResetToken();
    db.tokens[0].expiresAt = new Date(Date.now() - 1000);
    const res = await resetConfirm(token);
    expect(res.status).toBe(400);
    expect(db.users[0].passwordHash).toBe(hash);
  });

  it('refuses an older link once a newer one is sent', async () => {
    const first = await getResetToken();
    await getResetToken();
    expect((await resetConfirm(first)).status).toBe(400);
  });

  it('refuses an email-change link used as a reset link', async () => {
    const { accessToken } = await login();
    await emailChange(accessToken, 'new@example.com');
    expect((await resetConfirm(tokenFromMail(sent[0]))).status).toBe(400);
  });
});

describe('password change', () => {
  it('needs the current password', async () => {
    const { accessToken } = await login();
    const res = await changePassword(accessToken, 'wrong password');
    expect(res.status).toBe(400);
    expect(db.users[0].passwordHash).toBe(hash);
  });

  it('ends other sessions and keeps the caller logged in', async () => {
    const a = await login();
    const b = await login();
    expect((await refresh(b.cookie)).status).toBe(200);

    const res = await changePassword(a.accessToken);
    expect(res.status).toBe(200);
    expect(await bcrypt.compare('brand new password', db.users[0].passwordHash)).toBe(true);

    // The other session is dead: neither its refresh cookie nor its access token works.
    expect((await refresh(b.cookie)).status).toBe(401);
    expect((await changePassword(b.accessToken, 'brand new password', 'third password')).status).toBe(401);
    // So is the caller's old access token; the new one works.
    expect((await changePassword(a.accessToken, 'brand new password', 'third password')).status).toBe(401);
    expect((await changePassword(res.body.data.accessToken, 'brand new password', 'third password')).status).toBe(200);
  });

  it('refuses a request without a session', async () => {
    const res = await request(app)
      .post('/api/v1/auth/password/change')
      .send({ currentPassword: PASSWORD, newPassword: 'brand new password' });
    expect(res.status).toBe(401);
  });
});

describe('email change', () => {
  it('keeps the email unchanged until the link is used', async () => {
    const { accessToken } = await login();
    const res = await emailChange(accessToken, 'New@Example.com');
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('new@example.com');
    expect(db.users[0].email).toBe('e1@example.com');

    const ttl = db.tokens[0].expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(24 * 3600 * 1000 - 60_000);
    expect(ttl).toBeLessThanOrEqual(24 * 3600 * 1000);

    const token = tokenFromMail(sent[0]);
    expect((await emailConfirm(token)).status).toBe(200);
    expect(db.users[0].email).toBe('new@example.com');
    expect(db.users[0].emailVerifiedAt).toBeInstanceOf(Date);
    expect((await emailConfirm(token)).status).toBe(400);
  });

  it('refuses an expired link and leaves the email alone', async () => {
    const { accessToken } = await login();
    await emailChange(accessToken, 'new@example.com');
    db.tokens[0].expiresAt = new Date(Date.now() - 1000);
    expect((await emailConfirm(tokenFromMail(sent[0]))).status).toBe(400);
    expect(db.users[0].email).toBe('e1@example.com');
  });

  it('needs the current password and a free address', async () => {
    const { accessToken } = await login();
    expect((await emailChange(accessToken, 'new@example.com', 'wrong password')).status).toBe(400);
    expect((await emailChange(accessToken, 'e2@example.com')).status).toBe(409);
    expect(sent).toHaveLength(0);
    expect(db.tokens).toHaveLength(0);
  });

  it('saves nothing when the email cannot be sent', async () => {
    const { accessToken } = await login();
    setMailer({ send: async () => Promise.reject(new Error('down')) });
    expect((await emailChange(accessToken, 'new@example.com')).status).toBe(502);
    expect(db.tokens).toHaveLength(0);
  });
});
