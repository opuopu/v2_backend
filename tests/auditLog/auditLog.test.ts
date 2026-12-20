import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], units: [] as Row[], memberships: [] as Row[], logs: [] as Row[] };
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        if (!u) return null;
        return {
          ...u,
          memberships: db.memberships.filter((m) => m.userId === u.id),
          toolPermissions: [],
          complaintManager: null,
        };
      },
    },
    orgUnit: { findMany: async () => db.units },
    auditLog: {
      findMany: async ({ where, take }: Row) =>
        db.logs
          .filter((l) => (where.entity ? l.entity === where.entity : true))
          .filter((l) => (where.entityId ? l.entityId === where.entityId : true))
          .filter((l) => (where.actorId ? l.actorId === where.actorId : true))
          .filter((l) => (where.id ? l.id < where.id.lt : true))
          .sort((a, b) => (a.id < b.id ? 1 : -1))
          .slice(0, take)
          .map((l) => ({
            id: l.id,
            entity: l.entity,
            entityId: l.entityId,
            action: l.action,
            changes: l.changes,
            meta: l.meta,
            createdAt: l.createdAt,
            // Whole user row on purpose: the response must still carry only the safe fields.
            actor: l.actorId
              ? {
                  id: l.actorId,
                  employeeId: 'E-1',
                  fullName: 'Actor One',
                  email: 'secret@example.com',
                  passwordHash: 'hash-value',
                  designation: { name: 'Lead' },
                  memberships: [],
                }
              : null,
          })),
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SA = id(1);
const VIEWER = id(2);
const HEAD = id(3);
const MEMBER = id(4);
const UNIT = '10000000-0000-4000-8000-000000000001';
const TEAM = '10000000-0000-4000-8000-000000000002';

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const read = (as: string | null, qs = '') => {
  const r = request(app).get(`/api/v1/audit-logs${qs}`);
  return as ? r.set('Authorization', auth(as)) : r;
};

const user = (userId: string, systemRole = 'USER') => ({
  id: userId,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});

beforeEach(() => {
  invalidateOrgTree();
  db.users = [user(SA, 'SUPER_ADMIN'), user(VIEWER, 'VIEWER'), user(HEAD), user(MEMBER)];
  db.units = [
    { id: UNIT, type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
    { id: TEAM, type: 'TEAM', departmentKind: null, parentId: UNIT, isActive: true },
  ];
  db.memberships = [
    { userId: HEAD, unitId: UNIT, position: 'HEAD' },
    { userId: MEMBER, unitId: TEAM, position: 'MEMBER' },
  ];
  db.logs = Array.from({ length: 7 }, (_, i) => ({
    id: BigInt(i + 1),
    entity: i % 2 === 0 ? 'USER' : 'ORG_UNIT',
    entityId: i % 2 === 0 ? 'u-1' : 'o-1',
    action: 'UPDATE',
    actorId: i < 5 ? SA : null,
    changes: { before: {}, after: {} },
    meta: null,
    createdAt: new Date(),
  }));
});

describe('access', () => {
  it('P-241: no session is refused', async () => {
    expect((await read(null)).status).toBe(401);
  });

  it('P-242: Super Admin reads', async () => {
    expect((await read(SA)).status).toBe(200);
  });

  it('U-31: a Viewer reads until decided', async () => {
    expect((await read(VIEWER)).status).toBe(200);
  });

  it('P-244, P-246: a Head and a member with no admin scope are refused', async () => {
    expect((await read(HEAD)).status).toBe(403);
    expect((await read(MEMBER)).status).toBe(403);
  });

  it('there is no route that changes or deletes a row', async () => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await request(app)[method]('/api/v1/audit-logs/1').set('Authorization', auth(SA));
      expect(res.status).toBe(404);
    }
    const res = await request(app).post('/api/v1/audit-logs').set('Authorization', auth(SA));
    expect(res.status).toBe(404);
  });
});

describe('paging and filters', () => {
  it('returns the newest first, with no gaps and no repeats across pages', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await read(SA, `?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((r: any) => r.id));
      cursor = res.body.meta.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['7', '6', '5', '4', '3', '2', '1']);
    expect(cursor).toBeNull();
  });

  it('filters by entity, entity id and actor', async () => {
    const byEntity = await read(SA, '?entity=USER');
    expect(byEntity.body.data.map((r: any) => r.id)).toEqual(['7', '5', '3', '1']);
    const byId = await read(SA, '?entityId=o-1');
    expect(byId.body.data.map((r: any) => r.id)).toEqual(['6', '4', '2']);
    const byActor = await read(SA, `?actorId=${SA}`);
    expect(byActor.body.data).toHaveLength(5);
  });

  it('rejects a bad filter or cursor with 400', async () => {
    expect((await read(SA, '?entity=NOPE')).status).toBe(400);
    expect((await read(SA, '?cursor=abc')).status).toBe(400);
    expect((await read(SA, '?limit=1000')).status).toBe(400);
  });
});

describe('response shape', () => {
  it('returns the actor as safeUser: no email, no password hash', async () => {
    const res = await read(SA, '?limit=1&cursor=6');
    expect(res.body.data[0].actor).toEqual({
      id: SA,
      name: 'Actor One',
      employeeId: 'E-1',
      designation: 'Lead',
      teamName: null,
      serviceLineName: null,
      departmentName: null,
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('secret@example.com');
    expect(text).not.toContain('hash-value');
    expect(text).not.toContain('passwordHash');
  });

  it('a row with no actor gives actor null', async () => {
    const res = await read(SA, '?cursor=7');
    expect(res.body.data[0].actor).toBeNull();
  });
});
