import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    updates: [] as Row[],
    issues: [] as Row[],
    audits: [] as Row[],
    failAudit: false,
  };
  const inRange = (r: Row, where: Row) => r.createdAt >= where.createdAt.gte && r.createdAt <= where.createdAt.lte;
  const sweep = (key: 'updates' | 'issues') => async ({ where }: Row) => {
    const keep = db[key].filter((r) => !inRange(r, where));
    const count = db[key].length - keep.length;
    db[key] = keep;
    return { count };
  };
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { ...u, memberships: [], toolPermissions: [], complaintManager: null } : null;
      },
    },
    orgUnit: { findMany: async () => [] },
    updateSheetEntry: { deleteMany: sweep('updates') },
    issueEntry: { deleteMany: sweep('issues') },
    auditLog: {
      create: async ({ data }: Row) => {
        if (db.failAudit) throw new Error('audit down');
        db.audits.push(data);
        return { id: 'a' };
      },
    },
    // Real transactions roll back; this copy restores the rows when the callback throws.
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => {
      const saved = { updates: [...db.updates], issues: [...db.issues] };
      try {
        return await fn(fake);
      } catch (e) {
        db.updates = saved.updates;
        db.issues = saved.issues;
        throw e;
      }
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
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
const row = (day: string) => ({ createdAt: new Date(`${day}T12:00:00.000Z`) });

const run = (path: 'update-sheet' | 'issue-sheet', as: string | null, body: object) => {
  const r = request(app).post(`/api/v1/data-tools/${path}/delete`);
  return (as ? r.set('Authorization', auth(as)) : r).send(body);
};
const good = { from: '2026-01-10', to: '2026-01-20', confirm: 'DELETE' };

beforeEach(() => {
  invalidateOrgTree();
  db.failAudit = false;
  db.audits = [];
  db.users = [person(SA, 'SUPER_ADMIN'), person(USER, 'USER'), person(VIEWER, 'VIEWER')];
  db.updates = [row('2026-01-09'), row('2026-01-10'), row('2026-01-15'), row('2026-01-20'), row('2026-01-21')];
  db.issues = [row('2026-01-05'), row('2026-01-12'), row('2026-01-20')];
});

describe.each(['update-sheet', 'issue-sheet'] as const)('%s delete tool', (path) => {
  const rows = () => (path === 'update-sheet' ? db.updates : db.issues);

  it('refuses a request with no session', async () => {
    expect((await run(path, null, good)).status).toBe(401);
  });

  it.each([
    ['user', USER],
    ['viewer', VIEWER],
  ])('refuses a %s', async (_l, as) => {
    const before = rows().length;
    expect((await run(path, as, good)).status).toBe(403);
    expect(rows()).toHaveLength(before);
    expect(db.audits).toHaveLength(0);
  });

  it('refuses a missing or wrong confirmation value', async () => {
    const before = rows().length;
    expect((await run(path, SA, { from: good.from, to: good.to })).status).toBe(400);
    expect((await run(path, SA, { ...good, confirm: 'delete' })).status).toBe(400);
    expect(rows()).toHaveLength(before);
    expect(db.audits).toHaveLength(0);
  });

  it('refuses a bad or reversed date range', async () => {
    expect((await run(path, SA, { ...good, from: '10/01/2026' })).status).toBe(400);
    expect((await run(path, SA, { ...good, from: '2026-02-01' })).status).toBe(400);
  });

  it('deletes whole days at both ends and writes an audit row with the count', async () => {
    const res = await run(path, SA, good);
    expect(res.status).toBe(200);
    const expected = path === 'update-sheet' ? 3 : 2;
    expect(res.body.data.deleted).toBe(expected);
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({
      entity: path === 'update-sheet' ? 'UPDATE_SHEET' : 'ISSUE',
      action: 'DELETE',
      actorId: SA,
      meta: { from: good.from, to: good.to, count: expected },
    });
  });

  it('keeps the rows when the audit write fails', async () => {
    db.failAudit = true;
    const before = rows().length;
    expect((await run(path, SA, good)).status).toBeGreaterThanOrEqual(500);
    expect(rows()).toHaveLength(before);
  });
});
