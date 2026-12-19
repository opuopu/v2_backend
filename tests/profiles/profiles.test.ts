import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], profiles: [] as Row[], audits: [] as Row[], names: [] as Row[] };
  // ADR 0048: the database trigger records every name; the fake does the same on create and update.
  const key = (n: string) => n.trim().replace(/\s+/g, ' ').toLowerCase();
  const record = (r: Row) => {
    if (!db.names.some((x) => x.key === key(r.name))) db.names.push({ profileId: r.id, key: key(r.name) });
  };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !matches(row, v);
      if (v && typeof v === 'object' && 'equals' in v) return String(row[k]).toLowerCase() === v.equals.toLowerCase();
      return (row[k] ?? null) === v;
    });
  const pick = (r: Row) => ({ id: r.id, name: r.name, isActive: r.isActive });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { ...u, memberships: [], toolPermissions: [], complaintManager: null } : null;
      },
    },
    orgUnit: { findMany: async () => [] },
    profile: {
      findMany: async ({ where }: Row = {}) =>
        db.profiles
          .filter((d) => matches(d, where ?? {}))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(pick),
      findFirst: async ({ where }: Row) => {
        const r = db.profiles.find((d) => matches(d, where));
        return r ? pick(r) : null;
      },
      findUnique: async ({ where }: Row) => {
        const r = db.profiles.find((d) => d.id === where.id);
        return r ? pick(r) : null;
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), isActive: true, ...data };
        db.profiles.push(row);
        record(row);
        return pick(row);
      },
      update: async ({ where, data }: Row) => {
        const r = db.profiles.find((d) => d.id === where.id)!;
        Object.assign(r, data);
        if (data.name) record(r);
        return pick(r);
      },
    },
    profileName: {
      findUnique: async ({ where }: Row) => db.names.find((x) => x.key === where.key) ?? null,
    },
    project: { findMany: async () => [] },
    $executeRaw: async () => 0,
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push({ id: id(), ...data });
        return { id: 'a' };
      },
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(fake),
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

vi.mock('../../src/modules/Profile/profile.sheet', async () => (await import('../helpers/profileSheet')).anySheet);
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const d = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SA = p(1);
const USER = p(2);
const VIEWER = p(3);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole: string) => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const prof = (n: number, name: string, isActive = true) => ({ id: d(n), name, isActive });

const list = (as: string, qs = '') => request(app).get(`/api/v1/profiles${qs}`).set('Authorization', auth(as));
const post = (as: string, body: object) =>
  request(app).post('/api/v1/profiles').set('Authorization', auth(as)).send(body);
const patch = (as: string, id: string, body: object) =>
  request(app).patch(`/api/v1/profiles/${id}`).set('Authorization', auth(as)).send(body);

beforeEach(() => {
  invalidateOrgTree();
  db.audits = [];
  db.users = [person(SA, 'SUPER_ADMIN'), person(USER, 'USER'), person(VIEWER, 'VIEWER')];
  db.profiles = [prof(1, 'app_oreo_fiverr'), prof(2, 'app_zed_upwork'), prof(3, 'old_profile', false)];
  db.names = db.profiles.map((r) => ({ profileId: r.id, key: r.name.toLowerCase() }));
});

describe('profiles', () => {
  it('refuses a request with no session', async () => {
    expect((await request(app).get('/api/v1/profiles')).status).toBe(401);
  });

  it('lets any active user list, hiding inactive profiles', async () => {
    for (const as of [SA, USER, VIEWER]) {
      const res = await list(as);
      expect(res.status).toBe(200);
      expect(res.body.data.map((r: any) => r.name)).toEqual(['app_oreo_fiverr', 'app_zed_upwork']);
    }
  });

  it('shows inactive profiles only to a Super Admin who asks', async () => {
    expect((await list(SA, '?includeInactive=true')).body.data).toHaveLength(3);
    expect((await list(USER, '?includeInactive=true')).body.data).toHaveLength(2);
  });

  it.each([
    ['user', USER],
    ['viewer', VIEWER],
  ])('refuses a %s on every write', async (_l, as) => {
    expect((await post(as, { name: 'New' })).status).toBe(403);
    expect((await patch(as, d(1), { name: 'X' })).status).toBe(403);
    expect((await patch(as, d(1), { isActive: false })).status).toBe(403);
    expect(db.profiles).toHaveLength(3);
    expect(db.audits).toHaveLength(0);
  });

  it('creates a profile and writes the audit log', async () => {
    const res = await post(SA, { name: '  app_new_fiverr ' });
    expect(res.status).toBe(201);
    expect(res.body.data.name).toBe('app_new_fiverr');
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ entity: 'PROFILE', action: 'CREATE', actorId: SA });
  });

  it('refuses a duplicate name on create and rename, ignoring case', async () => {
    expect((await post(SA, { name: 'APP_OREO_FIVERR' })).status).toBe(409);
    expect((await patch(SA, d(2), { name: 'app_oreo_fiverr' })).status).toBe(409);
    expect(db.profiles).toHaveLength(3);
    expect(db.audits).toHaveLength(0);
  });

  it('renames, deactivates and reactivates with audit rows', async () => {
    expect((await patch(SA, d(1), { name: 'app_renamed' })).body.data.name).toBe('app_renamed');
    expect((await patch(SA, d(1), { isActive: false })).body.data.isActive).toBe(false);
    expect((await list(USER)).body.data.map((r: any) => r.id)).toEqual([d(2)]);
    expect((await patch(SA, d(1), { isActive: true })).body.data.isActive).toBe(true);
    expect(db.audits).toHaveLength(3);
  });

  it('writes nothing when nothing changes, and 404s an unknown id', async () => {
    expect((await patch(SA, d(1), { name: 'app_oreo_fiverr' })).status).toBe(200);
    expect(db.audits).toHaveLength(0);
    expect((await patch(SA, d(99), { name: 'x' })).status).toBe(404);
    expect((await patch(SA, 'nope', { name: 'x' })).status).toBe(404);
  });
});
