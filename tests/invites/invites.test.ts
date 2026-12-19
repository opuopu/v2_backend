import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the few Prisma calls the invite flow and requireActor make.
const { db, fake } = vi.hoisted(() => {
  process.env.BCRYPT_SALT_ROUND = '4';
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    tokens: [] as Row[],
    memberships: [] as Row[],
    audits: [] as Row[],
    designations: [] as Row[],
    units: [] as Row[],
  };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !(v instanceof Date) && 'gt' in v) return row[k] > v.gt;
      return row[k] === v;
    });
  const userView = (u: Row) => ({
    ...u,
    designation: null,
    memberships: db.memberships
      .filter((m) => m.userId === u.id)
      .map((m) => ({ unitId: m.unitId, position: m.position, unit: { name: 'Unit', type: 'TEAM', parent: null } })),
    toolPermissions: [],
    complaintManager: null,
  });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => matches(x, where));
        return u ? userView(u) : null;
      },
      findFirst: async ({ where }: Row) =>
        db.users.find((x) => (where.OR as Row[]).some((w) => matches(x, w))) ?? null,
      create: async ({ data }: Row) => {
        const row = { id: id(), sessionVersion: 0, emailVerifiedAt: null, deletedAt: null, systemRole: 'USER', ...data };
        db.users.push(row);
        return userView(row);
      },
      update: async ({ where, data }: Row) => {
        const u = db.users.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return { id: u.id };
      },
    },
    designation: { findFirst: async ({ where }: Row) => db.designations.find((d) => matches(d, where)) ?? null },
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
    membership: {
      create: async ({ data }: Row) => {
        const row = { id: id(), ...data };
        db.memberships.push(row);
        return { id: row.id };
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        const row = { id: id(), ...data };
        db.audits.push(row);
        return { id: row.id };
      },
    },
    orgUnit: { findMany: async () => db.units },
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
import { inviteRateLimitStore } from '../../src/modules/Invite/invite.service';

const DEPT = '10000000-0000-4000-8000-000000000001';
const LINE = '10000000-0000-4000-8000-000000000002';
const TEAM_A = '10000000-0000-4000-8000-000000000003';
const TEAM_B = '10000000-0000-4000-8000-000000000004';
const DESIGNATION = '20000000-0000-4000-8000-000000000001';
const LEADER = '30000000-0000-4000-8000-000000000001';
const MEMBER = '30000000-0000-4000-8000-000000000002';
const ADMIN = '30000000-0000-4000-8000-000000000003';
const MANAGER = '30000000-0000-4000-8000-000000000004';
const VIEWER = '30000000-0000-4000-8000-000000000005';

let sent: MailMessage[] = [];

const tokenFor = (userId: string) => jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret');

const body = (overrides: Record<string, unknown> = {}) => ({
  fullName: 'New Person',
  email: 'New.Person@Example.com',
  employeeId: 'E900',
  unitId: TEAM_A,
  designationId: DESIGNATION,
  ...overrides,
});

const invite = (as: string, payload: object = body()) =>
  request(app).post('/api/v1/invites').set('Authorization', `Bearer ${tokenFor(as)}`).send(payload);

const accept = (token: string, password = 'a strong password') =>
  request(app).post('/api/v1/invites/accept').send({ token, password });

const tokenFromMail = (m: MailMessage): string => {
  const match = m.text.match(/#token=([A-Za-z0-9_-]+)/);
  if (!match) throw new Error('no token in mail');
  return match[1];
};

const activeUser = (id: string, employeeId: string) => ({
  id,
  employeeId,
  fullName: employeeId,
  email: `${employeeId.toLowerCase()}@example.com`,
  passwordHash: 'x',
  emailVerifiedAt: new Date(),
  systemRole: 'USER',
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});

beforeEach(() => {
  inviteRateLimitStore.clear();
  sent = [];
  setMailer({ send: async (m) => void sent.push(m) });
  db.users = [activeUser(LEADER, 'E1'), activeUser(MEMBER, 'E2'), { ...activeUser(ADMIN, 'E3'), systemRole: 'SUPER_ADMIN' }, activeUser(MANAGER, 'E4'), { ...activeUser(VIEWER, 'E5'), systemRole: 'VIEWER' }];
  db.tokens = [];
  db.audits = [];
  db.designations = [{ id: DESIGNATION, name: 'Junior Executive', isActive: true }];
  db.units = [
    { id: DEPT, type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
    { id: LINE, type: 'SERVICE_LINE', departmentKind: null, parentId: DEPT, isActive: true },
    { id: TEAM_A, type: 'TEAM', departmentKind: null, parentId: LINE, isActive: true },
    { id: TEAM_B, type: 'TEAM', departmentKind: null, parentId: LINE, isActive: true },
  ];
  db.memberships = [
    { id: 'm1', userId: LEADER, unitId: TEAM_A, position: 'HEAD' },
    { id: 'm3', userId: MANAGER, unitId: LINE, position: 'HEAD' },
    { id: 'm2', userId: MEMBER, unitId: TEAM_A, position: 'MEMBER' },
  ];
});

describe('POST /invites', () => {
  it('creates an INVITED user with no password, stores only the token hash and audits it', async () => {
    const res = await invite(ADMIN);
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toMatch(/email|passwordHash/i);

    const user = db.users.find((u) => u.employeeId === 'E900')!;
    expect(user).toMatchObject({ accountStatus: 'INVITED', passwordHash: null, email: 'new.person@example.com' });

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('new.person@example.com');
    const raw = tokenFromMail(sent[0]);
    expect(Buffer.from(raw, 'base64url')).toHaveLength(32);

    expect(db.tokens).toHaveLength(1);
    const stored = db.tokens[0];
    expect(stored.tokenHash).toBe(crypto.createHash('sha256').update(raw).digest('hex'));
    expect(JSON.stringify(db)).not.toContain(raw);
    const ttl = stored.expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(48 * 3600 * 1000 - 60_000);
    expect(ttl).toBeLessThanOrEqual(48 * 3600 * 1000);
    expect(stored).toMatchObject({ kind: 'INVITE', unitId: TEAM_A, position: 'MEMBER', createdById: ADMIN });

    expect(db.audits).toContainEqual(
      expect.objectContaining({ entity: 'USER', entityId: user.id, action: 'CREATE', actorId: ADMIN }),
    );
  });

  it.each([
    ['Operations Manager', MANAGER],
    ['team Leader', LEADER],
    ['plain member', MEMBER],
    ['Viewer', VIEWER],
  ])('refuses a %s, in their own unit too (ADR 0102)', async (_l, who) => {
    const res = await invite(who);
    expect(res.status).toBe(403);
    if (who !== VIEWER) expect(res.body.message).toBe('Only the Super Admin can add new people. Ask the Super Admin.');
    expect(db.users).toHaveLength(5);
    expect(db.tokens).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('refuses an existing email or employee ID', async () => {
    const res = await invite(ADMIN, body({ employeeId: 'E2' }));
    expect(res.status).toBe(409);
  });

  it('rolls everything back when the email cannot be sent', async () => {
    setMailer({ send: async () => Promise.reject(new Error('down')) });
    const res = await invite(ADMIN);
    expect(res.status).toBe(502);
    expect(db.users).toHaveLength(5);
    expect(db.tokens).toHaveLength(0);
    expect(db.audits).toHaveLength(0);
  });

  it('rate limits invites per inviter', async () => {
    for (let i = 0; i < 20; i += 1) {
      const res = await invite(ADMIN, body({ email: `p${i}@example.com`, employeeId: `P${i}` }));
      expect(res.status).toBe(201);
    }
    const res = await invite(ADMIN, body({ email: 'p99@example.com', employeeId: 'P99' }));
    expect(res.status).toBe(429);
  });
});

describe('POST /invites/accept', () => {
  const inviteAndGetToken = async () => {
    const res = await invite(ADMIN);
    expect(res.status).toBe(201);
    return tokenFromMail(sent[0]);
  };

  it('sets the password, verifies the email, activates and creates the membership with the designation', async () => {
    const token = await inviteAndGetToken();
    const res = await accept(token);
    expect(res.status).toBe(200);

    const user = db.users.find((u) => u.employeeId === 'E900')!;
    expect(user.accountStatus).toBe('ACTIVE');
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user.designationId).toBe(DESIGNATION);
    expect(await bcrypt.compare('a strong password', user.passwordHash)).toBe(true);
    expect(db.memberships).toContainEqual(
      expect.objectContaining({ userId: user.id, unitId: TEAM_A, position: 'MEMBER', addedById: ADMIN }),
    );
    expect(db.tokens[0].usedAt).toBeInstanceOf(Date);
    expect(db.audits).toContainEqual(expect.objectContaining({ entity: 'MEMBERSHIP', action: 'CREATE' }));
    expect(db.audits).toContainEqual(
      expect.objectContaining({ entity: 'USER', entityId: user.id, action: 'STATUS_CHANGE' }),
    );
  });

  it('refuses a reused token', async () => {
    const token = await inviteAndGetToken();
    expect((await accept(token)).status).toBe(200);
    const again = await accept(token, 'another password');
    expect(again.status).toBe(400);
    expect(again.body.message).toBe('This invite link is invalid or has expired');
    expect(db.memberships.filter((m) => m.unitId === TEAM_A)).toHaveLength(3);
  });

  it('refuses an expired token', async () => {
    const token = await inviteAndGetToken();
    db.tokens[0].expiresAt = new Date(Date.now() - 1000);
    const res = await accept(token);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('This invite link is invalid or has expired');
    const user = db.users.find((u) => u.employeeId === 'E900')!;
    expect(user).toMatchObject({ accountStatus: 'INVITED', passwordHash: null });
  });

  it('refuses an unknown token', async () => {
    const res = await accept(crypto.randomBytes(32).toString('base64url'));
    expect(res.status).toBe(400);
  });
});

describe('no self-registration', () => {
  it('has no register or user-create route', async () => {
    for (const path of ['/api/v1/auth/register', '/api/v1/users', '/api/v1/users/create-user']) {
      const res = await request(app).post(path).send(body());
      expect(res.status).toBe(404);
    }
  });
});
