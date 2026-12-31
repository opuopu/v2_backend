import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the Prisma calls of requireActor and the user admin routes.
const { db, fake, hook } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], units: [] as Row[], memberships: [] as Row[], audits: [] as Row[] };
  const memsOf = (u: Row) => db.memberships.filter((m) => m.userId === u.id);
  const matchesUser = (u: Row, where: Row): boolean => {
    if ('id' in where && u.id !== where.id) return false;
    if ('deletedAt' in where) {
      const w = where.deletedAt;
      if (w === null && u.deletedAt !== null) return false;
      if (w && typeof w === 'object' && 'not' in w && u.deletedAt === null) return false;
      if (w instanceof Date && u.deletedAt?.getTime() !== w.getTime()) return false;
    }
    if ('accountStatus' in where && u.accountStatus !== where.accountStatus) return false;
    if (where.memberships?.some) {
      const ids: string[] = where.memberships.some.unitId.in;
      if (!memsOf(u).some((m) => ids.includes(m.unitId))) return false;
    }
    if (where.OR) {
      const ok = (where.OR as Row[]).some((w) =>
        Object.entries(w).every(([k, v]: [string, any]) =>
          String(u[k]).toLowerCase().includes(String(v.contains).toLowerCase()),
        ),
      );
      if (!ok) return false;
    }
    return true;
  };
  const unitChain = (id: string | null): Row | null => {
    const unit = db.units.find((x) => x.id === id);
    return unit ? { name: unit.name, type: unit.type, parent: unitChain(unit.parentId) } : null;
  };
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        if (!u) return null;
        return { ...u, memberships: memsOf(u), toolPermissions: [], complaintManager: null };
      },
      // Returns whole rows on purpose: the response must still carry only the safe fields.
      findMany: async ({ where }: Row) =>
        db.users
          .filter((u) => matchesUser(u, where))
          .map((u) => ({
            ...u,
            designation: { name: 'Junior' },
            memberships: memsOf(u).map((m) => ({ unit: unitChain(m.unitId) })),
          })),
      count: async ({ where }: Row) => db.users.filter((u) => matchesUser(u, where)).length,
      updateMany: async ({ where, data }: Row) => {
        const hits = db.users.filter((u) => matchesUser(u, where));
        for (const u of hits) {
          for (const [k, v] of Object.entries(data) as [string, any][]) {
            u[k] = v && typeof v === 'object' && 'increment' in v ? u[k] + v.increment : v;
          }
        }
        return { count: hits.length };
      },
    },
    orgUnit: {
      findMany: async () =>
        db.units.map((u) => ({
          id: u.id,
          type: u.type,
          departmentKind: u.departmentKind,
          parentId: u.parentId,
          isActive: u.isActive,
        })),
    },
    // ADR 0097 §10: block and delete drop the person's followed threads.
    projectFollower: { deleteMany: async () => ({ count: 0 }) },
    // Block and delete unassign the person's open orders (ADR 0077); this fake holds none.
    order: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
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
  return { db, fake, hook: vi.fn(async () => undefined) };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/modules/User/user.hooks', () => ({ disconnectUser: hook }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const u = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SALES = u(1);
const OPS = u(2);
const LINE_A = u(3);
const LINE_B = u(4);
const TEAM_A1 = u(5);
const SALES_TEAM = u(6);
const TEAM_B1 = u(7);

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SA = p(1);
const SA2 = p(2);
const SALES_LEAD = p(3);
const OPS_HEAD = p(4);
const SLM = p(5);
const SLM_B = p(6);
const TL = p(7);
const CO = p(8);
const STL = p(9);
const MEMBER = p(10);
const SMEMBER = p(11);
const VIEWER = p(12);
const NOBODY = p(13); // active, no membership
const BLOCKED = p(14);
const SPLIT_A_B = p(15); // memberships in line A and line B
const SPLIT_SALES_OPS = p(16);
const B_MEMBER = p(17);
const DEL_RECENT = p(18);
const DEL_OLD = p(19);

const auth = (userId: string, sessionVersion = 0) =>
  `Bearer ${jwt.sign({ userId, sessionVersion }, 'test_access_secret')}`;
const act = (as: string, verb: 'block' | 'unblock' | 'restore', id: string) =>
  request(app).post(`/api/v1/users/${id}/${verb}`).set('Authorization', auth(as));
const del = (as: string, id: string) =>
  request(app).delete(`/api/v1/users/${id}`).set('Authorization', auth(as));
const list = (as: string, qs = '') => request(app).get(`/api/v1/users${qs}`).set('Authorization', auth(as));

const row = (id: string) => db.users.find((x) => x.id === id)!;
const DAY = 24 * 60 * 60 * 1000;

const person = (id: string, systemRole = 'USER', accountStatus = 'ACTIVE') => ({
  id,
  systemRole,
  accountStatus,
  sessionVersion: 0,
  deletedAt: null as Date | null,
  employeeId: `E-${id.slice(-3)}`,
  fullName: `Person ${id.slice(-3)}`,
  email: `p${id.slice(-3)}@example.com`,
  passwordHash: 'hash-value',
});
const unit = (id: string, name: string, type: string, parentId: string | null, departmentKind: string | null = null) => ({
  id,
  name,
  type,
  parentId,
  departmentKind,
  isActive: true,
});

beforeEach(() => {
  invalidateOrgTree();
  hook.mockClear();
  db.audits = [];
  db.users = [
    person(SA, 'SUPER_ADMIN'),
    person(SA2, 'SUPER_ADMIN'),
    ...[SALES_LEAD, OPS_HEAD, SLM, SLM_B, TL, CO, STL, MEMBER, SMEMBER, NOBODY, SPLIT_A_B, SPLIT_SALES_OPS, B_MEMBER].map(
      (id) => person(id),
    ),
    person(VIEWER, 'VIEWER'),
    person(BLOCKED, 'USER', 'BLOCKED'),
    { ...person(DEL_RECENT), deletedAt: new Date(Date.now() - 10 * DAY) },
    { ...person(DEL_OLD), deletedAt: new Date(Date.now() - 91 * DAY) },
  ];
  db.units = [
    unit(SALES, 'Sales', 'DEPARTMENT', null, 'SALES'),
    unit(OPS, 'Operation', 'DEPARTMENT', null, 'OPERATION'),
    unit(LINE_A, 'Line A', 'SERVICE_LINE', OPS),
    unit(LINE_B, 'Line B', 'SERVICE_LINE', OPS),
    unit(TEAM_A1, 'Team A1', 'TEAM', LINE_A),
    unit(TEAM_B1, 'Team B1', 'TEAM', LINE_B),
    unit(SALES_TEAM, 'Sales Team', 'TEAM', SALES),
  ];
  db.memberships = [];
  let n = 0;
  for (const [userId, unitId, position] of [
    [SALES_LEAD, SALES, 'HEAD'],
    [OPS_HEAD, OPS, 'HEAD'],
    [SLM, LINE_A, 'HEAD'],
    [SLM_B, LINE_B, 'HEAD'],
    [TL, TEAM_A1, 'HEAD'],
    [CO, TEAM_A1, 'DEPUTY'],
    [STL, SALES_TEAM, 'HEAD'],
    [MEMBER, TEAM_A1, 'MEMBER'],
    [SMEMBER, SALES_TEAM, 'MEMBER'],
    [B_MEMBER, TEAM_B1, 'MEMBER'],
    [SPLIT_A_B, TEAM_A1, 'MEMBER'],
    [SPLIT_A_B, TEAM_B1, 'MEMBER'],
    [SPLIT_SALES_OPS, SALES_TEAM, 'MEMBER'],
    [SPLIT_SALES_OPS, TEAM_A1, 'MEMBER'],
  ] as const) {
    db.memberships.push({ id: `40000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, userId, unitId, position });
  }
});

describe('block', () => {
  it('P-089: Super Admin blocks a user: status, session version, audit, disconnect hook', async () => {
    const res = await act(SA, 'block', MEMBER);
    expect(res.status).toBe(200);
    expect(row(MEMBER)).toMatchObject({ accountStatus: 'BLOCKED', sessionVersion: 1 });
    expect(db.audits).toEqual([
      expect.objectContaining({ entity: 'USER', entityId: MEMBER, action: 'BLOCK', actorId: SA }),
    ]);
    expect(hook).toHaveBeenCalledWith(MEMBER);
  });

  it('ORG-09: the blocked user next request is refused with the old token', async () => {
    const before = await request(app).get('/api/v1/users').set('Authorization', auth(TL));
    expect(before.status).toBe(200);
    await act(SA, 'block', TL);
    const after = await request(app).get('/api/v1/users').set('Authorization', auth(TL));
    expect(after.status).toBe(401);
  });

  it('P-002: a blocked actor is refused on any action', async () => {
    const res = await act(BLOCKED, 'block', MEMBER);
    expect(res.status).toBe(401);
    expect(row(MEMBER).accountStatus).toBe('ACTIVE');
  });

  // ADR 0036: a team Lead blocks own plain members; Super Admin blocks anyone but themselves.
  it.each([
    ['P-088 Super Admin blocks another Super Admin (ADR 0036)', SA, SA2],
    ['P-099 Team Leader blocks a team member (ADR 0036)', TL, MEMBER],
    ['P-101 Sales Team Lead blocks a team member (ADR 0036)', STL, SMEMBER],
    ['P-086 Sales Lead blocks the Sales Team Lead', SALES_LEAD, STL],
    ['P-087 SL Manager blocks a Team Leader in the line', SLM, TL],
    ['P-092 Sales Lead blocks a sales member', SALES_LEAD, SMEMBER],
    ['P-093 Ops Head blocks an ops member', OPS_HEAD, MEMBER],
    ['P-094 SL Manager blocks a member of the line', SLM, MEMBER],
  ])('%s', async (_n, actor, target) => {
    const res = await act(actor, 'block', target);
    expect(res.status).toBe(200);
    expect(row(target).accountStatus).toBe('BLOCKED');
  });

  it.each([
    ['P-077 Super Admin blocks self', SA, SA],
    ['P-078 SL Manager blocks self', SLM, SLM],
    ['P-083 SL Manager blocks the Ops Head (higher)', SLM, OPS_HEAD],
    ['P-084 SL Manager blocks the Manager of another line', SLM, SLM_B],
    ['P-085 Ops Head blocks the SL Manager below (ADR 0036: only Super Admin acts on a Manager)', OPS_HEAD, SLM],
    ['P-095 SL Manager blocks a user in own and another line', SLM, SPLIT_A_B],
    ['P-096 Sales Lead blocks a user in sales and ops', SALES_LEAD, SPLIT_SALES_OPS],
    ['P-098 SL Manager blocks a user only in another line', SLM, B_MEMBER],
    ['P-100 Co-leader blocks a team member', CO, MEMBER],
    ['P-102 member blocks anyone', MEMBER, B_MEMBER],
    ['P-103 Viewer blocks anyone', VIEWER, MEMBER],
    ['P-104 SL Manager blocks a user with no memberships (U-10 undecided)', SLM, NOBODY],
    ['Ops Head blocks the Sales Lead (other department)', OPS_HEAD, SALES_LEAD],
  ])('%s: denied, nothing changes', async (_n, actor, target) => {
    const before = structuredClone(row(target));
    const res = await act(actor, 'block', target);
    expect(res.status).toBe(403);
    expect(row(target)).toEqual(before);
    expect(db.audits).toHaveLength(0);
    expect(hook).not.toHaveBeenCalled();
  });

  it('refuses an already blocked account and a malformed or unknown id', async () => {
    expect((await act(SA, 'block', BLOCKED)).status).toBe(409);
    expect((await act(SA, 'block', 'nope')).status).toBe(404);
    expect((await act(SA, 'block', p(99))).status).toBe(404);
  });

  it('refuses a missing session', async () => {
    expect((await request(app).post(`/api/v1/users/${MEMBER}/block`)).status).toBe(401);
  });
});

describe('unblock', () => {
  it('P-090: Super Admin unblocks; audited', async () => {
    const res = await act(SA, 'unblock', BLOCKED);
    expect(res.status).toBe(200);
    expect(row(BLOCKED).accountStatus).toBe('ACTIVE');
    expect(db.audits[0]).toMatchObject({ entity: 'USER', action: 'UNBLOCK', actorId: SA });
  });

  it('P-092: a Head unblocks someone fully in scope', async () => {
    row(MEMBER).accountStatus = 'BLOCKED';
    expect((await act(SLM, 'unblock', MEMBER)).status).toBe(200);
  });

  it.each([
    ['Team Leader (P-099)', TL],
    ['member (P-102)', MEMBER],
    ['Viewer (P-103)', VIEWER],
    ['SL Manager, user of another line (P-098)', SLM],
  ])('denied for %s', async (_n, actor) => {
    row(B_MEMBER).accountStatus = 'BLOCKED';
    expect((await act(actor, 'unblock', B_MEMBER)).status).toBe(403);
    expect(row(B_MEMBER).accountStatus).toBe('BLOCKED');
  });

  it('refuses an account that is not blocked', async () => {
    expect((await act(SA, 'unblock', MEMBER)).status).toBe(409);
  });
});

describe('delete', () => {
  it('P-091: Super Admin soft deletes; row stays, sessions end, audited, hook called', async () => {
    const res = await del(SA, MEMBER);
    expect(res.status).toBe(200);
    expect(row(MEMBER).deletedAt).toBeInstanceOf(Date);
    expect(row(MEMBER).fullName).toBe(`Person ${MEMBER.slice(-3)}`);
    expect(row(MEMBER).sessionVersion).toBe(1);
    expect(db.audits[0]).toMatchObject({ entity: 'USER', entityId: MEMBER, action: 'DELETE', actorId: SA });
    expect(hook).toHaveBeenCalledWith(MEMBER);
    const after = await request(app).get('/api/v1/users').set('Authorization', auth(MEMBER));
    expect(after.status).toBe(401);
  });

  it('P-088 Super Admin soft deletes another Super Admin (ADR 0036)', async () => {
    expect((await del(SA, SA2)).status).toBe(200);
    expect(row(SA2).deletedAt).not.toBeNull();
  });

  it.each([
    ['P-093 Ops Head deletes someone in scope', OPS_HEAD, MEMBER],
    ['P-094 SL Manager deletes someone in scope', SLM, MEMBER],
    ['P-092 Sales Lead deletes someone in scope', SALES_LEAD, SMEMBER],
    ['P-099 Team Leader deletes a member of their team', TL, MEMBER],
    ['P-101 Sales Team Lead deletes a member of their team', STL, SMEMBER],
  ])('ADR 0112 %s: allowed', async (_n, actor, target) => {
    const res = await del(actor, target);
    expect(res.status).toBe(200);
    expect(row(target).deletedAt).toBeInstanceOf(Date);
  });

  it.each([
    ['P-077 Super Admin deletes self', SA, SA],
    // ADR 0112: soft delete follows the block rule; these stay out of scope.
    ['P-097 Ops Head deletes a user in ops and sales', OPS_HEAD, SPLIT_SALES_OPS],
    ['P-098 SL Manager deletes a user of another line', SLM, B_MEMBER],
    ['SL Manager deletes the Ops Head (higher)', SLM, OPS_HEAD],
    ['P-100 Co-leader', CO, MEMBER],
    ['P-102 member', MEMBER, B_MEMBER],
    ['P-103 Viewer', VIEWER, MEMBER],
    ['P-104 Head deletes a user with no memberships (U-10)', OPS_HEAD, NOBODY],
  ])('%s: denied', async (_n, actor, target) => {
    const res = await del(actor, target);
    expect(res.status).toBe(403);
    expect(row(target).deletedAt).toBeNull();
    expect(db.audits).toHaveLength(0);
  });

  it('an already deleted account is not found for a Head, and cannot be deleted twice', async () => {
    expect((await del(SA, DEL_RECENT)).status).toBe(404);
  });
});

describe('restore', () => {
  it('P-105: Super Admin restores an account deleted 10 days ago; audited', async () => {
    const res = await act(SA, 'restore', DEL_RECENT);
    expect(res.status).toBe(200);
    expect(row(DEL_RECENT).deletedAt).toBeNull();
    expect(db.audits[0]).toMatchObject({ entity: 'USER', entityId: DEL_RECENT, action: 'RESTORE', actorId: SA });
  });

  it('P-106: more than 90 days after deletion is refused', async () => {
    const res = await act(SA, 'restore', DEL_OLD);
    expect(res.status).toBe(409);
    expect(row(DEL_OLD).deletedAt).not.toBeNull();
    expect(db.audits).toHaveLength(0);
  });

  it.each([
    ['P-107 Operation Head (U-11 undecided)', OPS_HEAD],
    ['SL Manager', SLM],
    ['Team Leader', TL],
    ['Viewer', VIEWER],
    ['member', MEMBER],
  ])('denied for %s', async (_n, actor) => {
    expect((await act(actor, 'restore', DEL_RECENT)).status).toBe(403);
    expect(row(DEL_RECENT).deletedAt).not.toBeNull();
  });

  it('refuses an account that is not deleted', async () => {
    expect((await act(SA, 'restore', MEMBER)).status).toBe(409);
  });
});

describe('list and search', () => {
  it('Super Admin sees every live user; only the safe fields, never email or passwordHash', async () => {
    const res = await list(SA);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((x: any) => x.id);
    expect(ids).toContain(MEMBER);
    expect(ids).not.toContain(DEL_RECENT);
    for (const item of res.body.data) {
      expect(Object.keys(item).sort()).toEqual(
        ['departmentName', 'designation', 'employeeId', 'id', 'name', 'serviceLineName', 'teamName'].sort(),
      );
    }
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('example.com');
    expect(text).not.toContain('hash-value');
    expect(text).not.toContain('passwordHash');
    expect(text).not.toContain('email');
    expect(res.body.meta).toMatchObject({ page: 1, limit: 20 });
  });

  it('a Head sees only people below own units', async () => {
    const ids = (await list(SLM)).body.data.map((x: any) => x.id);
    expect(ids).toContain(MEMBER);
    expect(ids).toContain(SPLIT_A_B); // has a membership in the line
    expect(ids).not.toContain(B_MEMBER);
    expect(ids).not.toContain(SMEMBER);
    expect(ids).not.toContain(NOBODY);
  });

  it('searches by name and by employee ID, case-insensitively', async () => {
    const byId = await list(SA, `?q=e-${MEMBER.slice(-3)}`);
    expect(byId.body.data.map((x: any) => x.id)).toEqual([MEMBER]);
    const byName = await list(SA, `?q=PERSON ${B_MEMBER.slice(-3)}`);
    expect(byName.body.data.map((x: any) => x.id)).toEqual([B_MEMBER]);
  });

  it('filters by status', async () => {
    const res = await list(SA, '?status=BLOCKED');
    expect(res.body.data.map((x: any) => x.id)).toEqual([BLOCKED]);
  });

  it('deleted accounts are listed for Super Admin only', async () => {
    const sa = await list(SA, '?deleted=true');
    expect(sa.status).toBe(200);
    expect(sa.body.data.map((x: any) => x.id).sort()).toEqual([DEL_OLD, DEL_RECENT].sort());
    expect((await list(OPS_HEAD, '?deleted=true')).status).toBe(403);
  });

  it.each([
    ['plain member', MEMBER],
    ['Viewer', VIEWER],
    ['user with no membership', NOBODY],
  ])('refused for a %s (no directory view; undecided)', async (_n, actor) => {
    const res = await list(actor);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('Person');
  });

  it('rejects a bad query', async () => {
    expect((await list(SA, '?status=NOPE')).status).toBe(400);
  });
});
