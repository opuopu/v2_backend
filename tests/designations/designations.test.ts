import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], designations: [] as Row[], audits: [] as Row[] };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !matches(row, v);
      if (v && typeof v === 'object' && 'equals' in v) return String(row[k]).toLowerCase() === v.equals.toLowerCase();
      return (row[k] ?? null) === v;
    });
  const pick = (r: Row) => ({ id: r.id, name: r.name, isActive: r.isActive, sortOrder: r.sortOrder });
  const sorted = () => [...db.designations].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { ...u, memberships: [], toolPermissions: [], complaintManager: null } : null;
      },
    },
    orgUnit: { findMany: async () => [] },
    designation: {
      findMany: async ({ where }: Row = {}) => sorted().filter((d) => matches(d, where ?? {})).map(pick),
      findFirst: async ({ where, orderBy }: Row) => {
        if (orderBy?.sortOrder === 'desc') {
          const r = [...db.designations].sort((a, b) => b.sortOrder - a.sortOrder)[0];
          return r ? pick(r) : null;
        }
        const r = db.designations.find((d) => matches(d, where));
        return r ? pick(r) : null;
      },
      findUnique: async ({ where }: Row) => {
        const r = db.designations.find((d) => d.id === where.id);
        return r ? pick(r) : null;
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), isActive: true, ...data };
        db.designations.push(row);
        return pick(row);
      },
      update: async ({ where, data }: Row) => {
        const r = db.designations.find((d) => d.id === where.id)!;
        Object.assign(r, data);
        return pick(r);
      },
    },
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
const desig = (n: number, name: string, isActive = true) => ({ id: d(n), name, isActive, sortOrder: n });

const list = (as: string, qs = '') =>
  request(app).get(`/api/v1/designations${qs}`).set('Authorization', auth(as));
const post = (as: string, body: object) =>
  request(app).post('/api/v1/designations').set('Authorization', auth(as)).send(body);
const patch = (as: string, id: string, body: object) =>
  request(app).patch(`/api/v1/designations/${id}`).set('Authorization', auth(as)).send(body);
const reorder = (as: string, ids: string[]) =>
  request(app).put('/api/v1/designations/order').set('Authorization', auth(as)).send({ ids });

beforeEach(() => {
  invalidateOrgTree();
  db.audits = [];
  db.users = [person(SA, 'SUPER_ADMIN'), person(USER, 'USER'), person(VIEWER, 'VIEWER')];
  db.designations = [desig(1, 'Engineer'), desig(2, 'Designer'), desig(3, 'Retired Role', false)];
});

describe('designations', () => {
  it.each([
    ['user', USER],
    ['viewer', VIEWER],
  ])('refuses a %s on every write', async (_l, as) => {
    expect((await post(as, { name: 'New' })).status).toBe(403);
    expect((await patch(as, d(1), { name: 'X' })).status).toBe(403);
    expect((await patch(as, d(1), { isActive: false })).status).toBe(403);
    expect((await reorder(as, [d(2), d(1)])).status).toBe(403);
    expect(db.designations).toHaveLength(3);
    expect(db.audits).toHaveLength(0);
  });

  it('refuses a duplicate name on create and rename, ignoring case', async () => {
    expect((await post(SA, { name: 'engineer' })).status).toBe(409);
    expect((await patch(SA, d(2), { name: 'ENGINEER' })).status).toBe(409);
    expect(db.designations).toHaveLength(3);
  });

  it('hides the inactive entry from the dropdown list', async () => {
    const res = await list(USER);
    expect(res.status).toBe(200);
    expect(res.body.data.map((x: any) => x.name)).toEqual(['Engineer', 'Designer']);
    const withInactive = await list(USER, '?includeInactive=true');
    expect(withInactive.body.data).toHaveLength(2);
    const admin = await list(SA, '?includeInactive=true');
    expect(admin.body.data).toHaveLength(3);
  });

  it('Super Admin creates, renames, deactivates, reactivates and reorders, each audited', async () => {
    const created = await post(SA, { name: 'Analyst' });
    expect(created.status).toBe(201);
    expect(created.body.data.sortOrder).toBe(4);
    expect((await patch(SA, d(1), { name: 'Senior Engineer' })).body.data.name).toBe('Senior Engineer');
    expect((await patch(SA, d(1), { isActive: false })).body.data.isActive).toBe(false);
    expect((await patch(SA, d(3), { isActive: true })).body.data.isActive).toBe(true);
    const res = await reorder(SA, [d(2), d(1)]);
    expect(res.status).toBe(200);
    expect(res.body.data.slice(0, 2).map((x: any) => x.id)).toEqual([d(2), d(1)]);
    expect(db.audits.map((a) => a.action)).toEqual(['CREATE', 'UPDATE', 'UPDATE', 'UPDATE', 'UPDATE']);
    expect(db.audits.every((a) => a.entity === 'DESIGNATION' && a.actorId === SA)).toBe(true);
  });

  it('answers 404 for an unknown or malformed id and 400 for an empty change', async () => {
    expect((await patch(SA, d(99), { name: 'X' })).status).toBe(404);
    expect((await patch(SA, 'nope', { name: 'X' })).status).toBe(404);
    expect((await patch(SA, d(1), {})).status).toBe(400);
    expect((await reorder(SA, [d(99)])).status).toBe(404);
  });
});
