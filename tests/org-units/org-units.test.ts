import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the Prisma calls of requireActor and the org unit routes.
const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], units: [] as Row[], memberships: [] as Row[], audits: [] as Row[] };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !matches(row, v);
      if (k === 'user') return matches(db.users.find((u) => u.id === row.userId) ?? {}, v);
      if (v && typeof v === 'object' && 'equals' in v) return String(row[k]).toLowerCase() === v.equals.toLowerCase();
      return (row[k] ?? null) === v;
    });
  const pick = (row: Row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    departmentKind: row.departmentKind,
    parentId: row.parentId,
    isActive: row.isActive,
  });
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
    orgUnit: {
      findMany: async () => db.units.map(pick),
      findFirst: async ({ where }: Row) => {
        const u = db.units.find((x) => matches(x, where));
        return u ? pick(u) : null;
      },
      findUnique: async ({ where }: Row) => {
        const u = db.units.find((x) => x.id === where.id);
        return u ? pick(u) : null;
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), isActive: true, ...data };
        db.units.push(row);
        return pick(row);
      },
      update: async ({ where, data }: Row) => {
        const u = db.units.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return pick(u);
      },
      count: async ({ where }: Row) => db.units.filter((u) => matches(u, where)).length,
    },
    membership: { count: async ({ where }: Row) => db.memberships.filter((m) => matches(m, where)).length },
    // ADR 0099: name mappings and running projects; the real-database cases are in tests/org/org-rules-0099.test.ts.
    teamAlias: { findUnique: async () => null, create: async () => ({ id: id() }) },
    project: { count: async () => 0 },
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
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';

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
const SALES_LEAD = p(2);
const OPS_HEAD = p(3);
const SLM = p(4);
const TL = p(5);
const CO = p(6);
const STL = p(7);
const MEMBER = p(8);
const SMEMBER = p(9);
const VIEWER = p(10);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const create = (as: string, body: object) =>
  request(app).post('/api/v1/org-units').set('Authorization', auth(as)).send(body);
const rename = (as: string, id: string, name = 'Renamed') =>
  request(app).patch(`/api/v1/org-units/${id}`).set('Authorization', auth(as)).send({ name });
const close = (as: string, id: string) =>
  request(app).post(`/api/v1/org-units/${id}/close`).set('Authorization', auth(as)).send({});

const team = (parentId: string, name = 'New Team') => ({ type: 'TEAM', name, parentId });
const line = (name = 'New Line') => ({ type: 'SERVICE_LINE', name, parentId: OPS });

const person = (id: string, systemRole = 'USER') => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const unit = (id: string, name: string, type: string, parentId: string | null, departmentKind: string | null = null) => ({
  id,
  name,
  type,
  parentId,
  departmentKind,
  isActive: true,
});
const member = (userId: string, unitId: string, position: string) => ({ userId, unitId, position });

beforeEach(() => {
  invalidateOrgTree();
  db.audits = [];
  db.users = [
    person(SA, 'SUPER_ADMIN'),
    ...[SALES_LEAD, OPS_HEAD, SLM, TL, CO, STL, MEMBER, SMEMBER].map((id) => person(id)),
    person(VIEWER, 'VIEWER'),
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
  db.memberships = [
    member(SALES_LEAD, SALES, 'HEAD'),
    member(OPS_HEAD, OPS, 'HEAD'),
    member(SLM, LINE_A, 'HEAD'),
    member(TL, TEAM_A1, 'HEAD'),
    member(CO, TEAM_A1, 'DEPUTY'),
    member(STL, SALES_TEAM, 'HEAD'),
    member(MEMBER, TEAM_A1, 'MEMBER'),
    member(SMEMBER, SALES_TEAM, 'MEMBER'),
  ];
});

/** An empty team, so a close is not refused for having members. */
const emptyTeam = (parentId: string) => {
  const id = u(50);
  db.units.push(unit(id, 'Empty', 'TEAM', parentId));
  invalidateOrgTree();
  return id;
};

describe('departments and service lines', () => {
  it('P-006: Super Admin creates a service line and a missing department', async () => {
    expect((await create(SA, line())).status).toBe(201);
    db.units = db.units.filter((x) => x.id !== SALES_TEAM && x.id !== SALES);
    const res = await create(SA, { type: 'DEPARTMENT', name: 'Sales', departmentKind: 'SALES' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null });
  });

  it('refuses a third department', async () => {
    expect((await create(SA, { type: 'DEPARTMENT', name: 'Other', departmentKind: 'SALES' })).status).toBe(409);
  });

  it('P-007: Super Admin renames and closes a service line', async () => {
    db.units.push(unit(u(60), 'Empty Line', 'SERVICE_LINE', OPS));
    expect((await rename(SA, LINE_A)).status).toBe(200);
    expect((await close(SA, u(60))).status).toBe(200);
  });

  it.each([
    ['P-008 Sales Lead', SALES_LEAD],
    ['P-009 Ops Head', OPS_HEAD],
    ['P-010 SL Manager', SLM],
    ['P-011 Team Leader', TL],
    ['P-011 Sales Team Lead', STL],
    ['P-012 Ops member', MEMBER],
    ['P-012 Sales member', SMEMBER],
    ['P-013 Viewer', VIEWER],
  ])('%s cannot create a service line or department', async (_label, as) => {
    expect((await create(as, line())).status).toBe(403);
    db.units = db.units.filter((x) => x.id !== SALES_TEAM && x.id !== SALES);
    expect((await create(as, { type: 'DEPARTMENT', name: 'Sales', departmentKind: 'SALES' })).status).toBe(403);
  });

  it('P-014 (U-01): Ops Head cannot rename or close a service line', async () => {
    expect((await rename(OPS_HEAD, LINE_A)).status).toBe(403);
    expect((await close(OPS_HEAD, LINE_A)).status).toBe(403);
  });
});

describe('sub-teams', () => {
  it('P-029: Super Admin creates and closes a sub-team anywhere', async () => {
    expect((await create(SA, team(LINE_B))).status).toBe(201);
    expect((await create(SA, team(SALES, 'Sales New'))).status).toBe(201); // ADR 0036: Sales teams sit directly under Sales
    expect((await close(SA, emptyTeam(LINE_A))).status).toBe(200);
  });

  it('P-030 and P-031 (ADR 0036): a Sales department Head (not a Manager) adds no team, but renames an existing one', async () => {
    expect((await create(SALES_LEAD, team(SALES))).status).toBe(403);
    expect((await rename(SALES_LEAD, SALES_TEAM)).status).toBe(200);
  });

  it('P-032 (ADR 0036): only the sub-department Manager creates teams in it, not the Operation department Head', async () => {
    expect((await create(OPS_HEAD, team(LINE_B))).status).toBe(403);
  });

  it('P-033: SL Manager creates, renames and closes a sub-team in own service line', async () => {
    const res = await create(SLM, team(LINE_A));
    expect(res.status).toBe(201);
    expect((await rename(SLM, TEAM_A1)).status).toBe(200);
    expect((await close(SLM, res.body.data.id)).status).toBe(200);
  });

  it('P-034: SL Manager cannot create, rename or close in another service line', async () => {
    expect((await create(SLM, team(LINE_B))).status).toBe(403);
    expect((await rename(SLM, TEAM_B1)).status).toBe(403);
    expect((await close(SLM, emptyTeam(LINE_B))).status).toBe(403);
  });

  it('P-035: Sales Lead cannot create a sub-team in a service line', async () => {
    expect((await create(SALES_LEAD, team(LINE_A))).status).toBe(403);
  });

  it('P-036: Team Leader and Co-leader cannot create a sub-team or close their team', async () => {
    for (const as of [TL, CO]) {
      expect((await create(as, team(TEAM_A1))).status).toBe(400);
      expect((await create(as, team(LINE_A))).status).toBe(403);
      expect((await close(as, TEAM_A1)).status).toBe(403);
      expect((await rename(as, TEAM_A1)).status).toBe(403);
    }
  });

  it('P-037: Sales Team Lead cannot close or rename own team', async () => {
    expect((await close(STL, SALES_TEAM)).status).toBe(403);
    expect((await rename(STL, SALES_TEAM)).status).toBe(403);
  });

  it('P-038: members cannot create or close a team', async () => {
    expect((await create(MEMBER, team(LINE_A))).status).toBe(403);
    expect((await create(SMEMBER, team(LINE_A))).status).toBe(403);
    expect((await close(MEMBER, TEAM_A1)).status).toBe(403);
    expect((await close(SMEMBER, SALES_TEAM)).status).toBe(403);
  });

  it('P-039: Viewer cannot create or close a team', async () => {
    expect((await create(VIEWER, team(LINE_A))).status).toBe(403);
    expect((await close(VIEWER, emptyTeam(LINE_A))).status).toBe(403);
  });
});

describe('tree shape', () => {
  it('refuses a team under the wrong parent type', async () => {
    const operation = await create(SA, team(OPS));
    expect(operation.status).toBe(400);
    expect(operation.body.message).toMatch(/sub-department/);
    expect((await create(SA, team(TEAM_A1))).status).toBe(400);
    expect(db.units).toHaveLength(7);
  });

  it('puts a sub-department under Operation or Sales (ADR 0081), never under BDT or another sub-department', async () => {
    expect((await create(SA, { type: 'SERVICE_LINE', name: 'X', parentId: SALES })).status).toBe(201);
    expect((await create(SA, { type: 'SERVICE_LINE', name: 'X', parentId: OPS })).status).toBe(201);
    expect((await create(SA, { type: 'SERVICE_LINE', name: 'Y', parentId: LINE_A })).status).toBe(400);
  });

  it('ADR 0081: a Sales sub-department takes teams; only Super Admin makes the sub-department', async () => {
    const sub = await create(SA, { type: 'SERVICE_LINE', name: 'Sales Unit', parentId: SALES });
    expect(sub.status).toBe(201);
    expect((await create(SALES_LEAD, { type: 'SERVICE_LINE', name: 'Other', parentId: SALES })).status).toBe(403);
    expect((await create(SA, team(sub.body.data.id, 'Sales Unit Team'))).status).toBe(201);
  });

  it('ADR 0081: a team name is used once in the whole portal, so the KAM sheet matches one team', async () => {
    const dup = await create(SA, team(LINE_B, 'TEAM  a1'));
    expect(dup.status).toBe(409);
    expect(dup.body.message).toMatch(/KAM sheet/);
    expect((await create(SA, team(SALES, 'Team A1'))).status).toBe(409);
    expect((await rename(SA, TEAM_B1, 'team a1')).status).toBe(409);
    expect((await create(SA, team(LINE_B, 'Brand New'))).status).toBe(201);
  });

  it('refuses a closed parent and a duplicate name', async () => {
    expect((await create(SA, team(LINE_A, 'team a1'))).status).toBe(409);
    db.units.find((x) => x.id === LINE_B)!.isActive = false;
    invalidateOrgTree();
    expect((await create(SA, team(LINE_B))).status).toBe(400);
  });
});

describe('closing', () => {
  it('refuses with 409 while active members remain', async () => {
    const res = await close(SLM, TEAM_A1);
    expect(res.status).toBe(409);
    expect(db.units.find((x) => x.id === TEAM_A1)!.isActive).toBe(true);
  });

  it('refuses with 409 while open child units remain', async () => {
    db.memberships = db.memberships.filter((m) => m.unitId !== LINE_A);
    expect((await close(SA, LINE_A)).status).toBe(409);
  });

  it('ignores blocked members', async () => {
    db.memberships = db.memberships.filter((m) => m.userId === MEMBER || m.unitId !== TEAM_A1);
    db.users.find((x) => x.id === MEMBER)!.accountStatus = 'BLOCKED';
    expect((await close(SLM, TEAM_A1)).status).toBe(200);
  });
});

describe('audit and cache', () => {
  it('writes before and after on every write', async () => {
    const created = await create(SLM, team(LINE_A));
    const id = created.body.data.id;
    await rename(SLM, id, 'Better');
    await close(SLM, id);
    expect(db.audits.map((a) => [a.entity, a.action, a.entityId, a.actorId])).toEqual([
      ['ORG_UNIT', 'CREATE', id, SLM],
      ['ORG_UNIT', 'UPDATE', id, SLM],
      // ADR 0099: the old name stays a KAM sheet mapping.
      ['TEAM_ALIAS', 'CREATE', expect.any(String), SLM],
      ['ORG_UNIT', 'STATUS_CHANGE', id, SLM],
    ]);
    expect(db.audits[0].changes).toMatchObject({ before: null, after: { name: 'New Team', parentId: LINE_A } });
    expect(db.audits[1].changes).toEqual({ before: { name: 'New Team' }, after: { name: 'Better' } });
    expect(db.audits[3].changes).toEqual({ before: { isActive: true }, after: { isActive: false } });
  });

  it('refreshes the cached tree after a write', async () => {
    await getOrgTree();
    const created = await create(SLM, team(LINE_A));
    const id = created.body.data.id;
    expect((await getOrgTree()).get(id)).toMatchObject({ type: 'TEAM', parentId: LINE_A, isActive: true });
    // The next request sees the new team, so its manager may rename it.
    expect((await rename(SLM, id)).status).toBe(200);
    await close(SLM, id);
    expect((await getOrgTree()).get(id)?.isActive).toBe(false);
  });
});
