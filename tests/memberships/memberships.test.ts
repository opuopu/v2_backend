import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the Prisma calls of requireActor and the membership routes.
// It also enforces the real database rule: one HEAD per unit, except a Sales team (ADR 0099).
const { db, fake, moveAllowed, hook, resync } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    units: [] as Row[],
    memberships: [] as Row[],
    designations: [] as Row[],
    audits: [] as Row[],
    clients: [] as Row[],
  };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !matches(row, v);
      if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
      if (k === 'AND') return (v as Row[]).every((w) => matches(row, w));
      // Lead picker: `memberships: { some: { unitId, position: { not: 'HEAD' } } }`.
      if (k === 'memberships' && v?.some?.unitId)
        return db.memberships.some((m) => m.userId === row.id && m.unitId === v.some.unitId && m.position !== v.some.position?.not);
      // ADR 0077 candidate search: `memberships: { none: { unit: { type } } }`.
      if (k === 'memberships' && v?.none?.unit?.type)
        return !db.memberships.some((m) => m.userId === row.id && db.units.find((u) => u.id === m.unitId)?.type === v.none.unit.type);
      if (v && typeof v === 'object' && 'contains' in v)
        return String(row[k]).toLowerCase().includes(v.contains.toLowerCase());
      return (row[k] ?? null) === v;
    });
  const checkHeads = () => {
    const seen = new Set<string>();
    for (const m of db.memberships) {
      const unit = db.units.find((u) => u.id === m.unitId);
      const parent = db.units.find((u) => u.id === unit?.parentId);
      if (m.position !== 'HEAD' || (unit?.type === 'TEAM' && parent?.departmentKind === 'SALES')) continue;
      if (seen.has(m.unitId)) throw new Error('memberships_one_head violated');
      seen.add(m.unitId);
    }
  };
  const pickM = (m: Row) => ({ id: m.id, userId: m.userId, unitId: m.unitId, position: m.position });
  const withMemberships = (u: Row) => ({
    ...u,
    memberships: db.memberships.filter((m) => m.userId === u.id),
    toolPermissions: [],
    complaintManager: null,
  });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? withMemberships(u) : null;
      },
      findFirst: async ({ where }: Row) => {
        const u = db.users.find((x) => matches(x, where));
        return u ? withMemberships(u) : null;
      },
      findMany: async ({ where }: Row) =>
        db.users
          .filter((x) => matches(x, where))
          .map((u) => ({
            id: u.id,
            employeeId: u.employeeId,
            fullName: u.fullName,
            memberships: db.memberships
              .filter((m) => m.userId === u.id)
              .map((m) => ({ unitId: m.unitId, position: m.position, unit: { name: db.units.find((x) => x.id === m.unitId)?.name } })),
          })),
      update: async ({ where, data }: Row) => {
        Object.assign(db.users.find((x) => x.id === where.id)!, data);
        return { id: where.id };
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
      findUnique: async ({ where }: Row) => {
        const u = db.units.find((x) => x.id === (where as { id: string }).id);
        return u ? { name: u.id } : null;
      },
    },
    // Direct Clients chats of a team (the after-commit resync of a new Head).
    directClient: {
      findMany: async ({ where }: Row) =>
        db.clients.filter((c) => (where.OR as Row[]).some((w) => w.teamId === c.teamId || w.teamLinks?.some?.teamId === c.teamId)).map((c) => ({ id: c.id })),
    },
    designation: { findFirst: async ({ where }: Row) => db.designations.find((d) => matches(d, where)) ?? null },
    membership: {
      findUnique: async ({ where }: Row) => {
        const m = db.memberships.find((x) => x.id === where.id);
        return m ? pickM(m) : null;
      },
      findFirst: async ({ where }: Row) => {
        const m = db.memberships.find((x) => matches(x, where));
        return m ? pickM(m) : null;
      },
      findMany: async ({ where }: Row) => db.memberships.filter((x) => matches(x, where)).map(pickM),
      count: async ({ where }: Row) => db.memberships.filter((x) => x.userId === where.userId && x.id !== where.NOT?.id).length,
      create: async ({ data }: Row) => {
        if (db.memberships.some((m) => m.userId === data.userId && m.unitId === data.unitId))
          throw new Error('unique violated');
        const row = { id: id(), ...data };
        db.memberships.push(row);
        checkHeads();
        return pickM(row);
      },
      update: async ({ where, data }: Row) => {
        const m = db.memberships.find((x) => x.id === where.id)!;
        Object.assign(m, data);
        checkHeads();
        return pickM(m);
      },
      delete: async ({ where }: Row) => {
        db.memberships = db.memberships.filter((x) => x.id !== where.id);
        return { id: where.id };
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
  return { db, fake, moveAllowed: { value: false }, hook: vi.fn(async () => undefined), resync: vi.fn(async () => [] as string[]) };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
// Who may move a member is undecided (U-08), so the rule always refuses. The flag lets one test
// exercise the move itself.
vi.mock('../../src/authz/rules', async (orig) => ({
  ...(await orig<typeof import('../../src/authz/rules')>()),
  canMoveMember: () => moveAllowed.value,
}));
vi.mock('../../src/modules/Membership/membership.hooks', () => ({
  onMemberMoved: hook,
  onMemberRemoved: async () => undefined,
  leadTicketsHeldBy: async () => [],
  onHeadChanged: async () => ({ dcClientIds: [], dcRemoved: [] }),
}));
vi.mock('../../src/modules/DirectClient/dc.resync', () => ({ dcResyncClient: resync }));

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
const SALES_TEAM2 = u(8);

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
const FREE = p(11); // active, no membership
const BLOCKED = p(12);
const CO2 = p(13);
const B1_MEMBER = p(14);

const DESIG = '30000000-0000-4000-8000-000000000001';
const OLD_DESIG = '30000000-0000-4000-8000-000000000002';

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const add = (as: string, body: object) =>
  request(app).post('/api/v1/memberships').set('Authorization', auth(as)).send(body);
const setPos = (as: string, id: string, position: string) =>
  request(app).patch(`/api/v1/memberships/${id}`).set('Authorization', auth(as)).send({ position });
const remove = (as: string, id: string) =>
  request(app).delete(`/api/v1/memberships/${id}`).set('Authorization', auth(as));
const move = (as: string, id: string, unitId: string) =>
  request(app).post(`/api/v1/memberships/${id}/move`).set('Authorization', auth(as)).send({ unitId });

const body = (unitId: string, position = 'MEMBER', userId = FREE) => ({
  userId,
  unitId,
  position,
  designationId: DESIG,
});

const mid = (userId: string, unitId: string): string =>
  db.memberships.find((m) => m.userId === userId && m.unitId === unitId)!.id;
const heads = (unitId: string) => db.memberships.filter((m) => m.unitId === unitId && m.position === 'HEAD');

const person = (id: string, systemRole = 'USER', accountStatus = 'ACTIVE') => ({
  id,
  systemRole,
  accountStatus,
  sessionVersion: 0,
  deletedAt: null,
  employeeId: `E-${id.slice(-3)}`,
  fullName: `Person ${id.slice(-3)}`,
  designationId: OLD_DESIG,
});
const unit = (id: string, name: string, type: string, parentId: string | null, departmentKind: string | null = null) => ({
  id,
  name,
  type,
  parentId,
  departmentKind,
  isActive: true,
});
const member = (userId: string, unitId: string, position: string) => ({
  id: `40000000-0000-4000-8000-${String(db.memberships.length + 1).padStart(12, '0')}`,
  userId,
  unitId,
  position,
});

beforeEach(() => {
  invalidateOrgTree();
  moveAllowed.value = false;
  hook.mockClear();
  resync.mockClear();
  db.audits = [];
  db.clients = [{ id: 'client-a1', teamId: TEAM_A1 }];
  db.users = [
    person(SA, 'SUPER_ADMIN'),
    ...[SALES_LEAD, OPS_HEAD, SLM, TL, CO, CO2, STL, MEMBER, SMEMBER, FREE, B1_MEMBER].map((id) => person(id)),
    person(VIEWER, 'VIEWER'),
    person(BLOCKED, 'USER', 'BLOCKED'),
  ];
  db.units = [
    unit(SALES, 'Sales', 'DEPARTMENT', null, 'SALES'),
    unit(OPS, 'Operation', 'DEPARTMENT', null, 'OPERATION'),
    unit(LINE_A, 'Line A', 'SERVICE_LINE', OPS),
    unit(LINE_B, 'Line B', 'SERVICE_LINE', OPS),
    unit(TEAM_A1, 'Team A1', 'TEAM', LINE_A),
    unit(TEAM_B1, 'Team B1', 'TEAM', LINE_B),
    unit(SALES_TEAM, 'Sales Team', 'TEAM', SALES),
    unit(SALES_TEAM2, 'Sales Team 2', 'TEAM', SALES),
  ];
  db.designations = [
    { id: DESIG, name: 'Junior', isActive: true },
    { id: OLD_DESIG, name: 'Senior', isActive: true },
  ];
  db.memberships = [];
  for (const [uid, unitId, pos] of [
    [SALES_LEAD, SALES, 'HEAD'],
    [OPS_HEAD, OPS, 'HEAD'],
    [SLM, LINE_A, 'HEAD'],
    [TL, TEAM_A1, 'HEAD'],
    [CO, TEAM_A1, 'DEPUTY'],
    [CO2, TEAM_A1, 'DEPUTY'],
    [STL, SALES_TEAM, 'HEAD'],
    [MEMBER, TEAM_A1, 'MEMBER'],
    [SMEMBER, SALES_TEAM, 'MEMBER'],
    [B1_MEMBER, TEAM_B1, 'MEMBER'],
  ] as const) {
    db.memberships.push(member(uid, unitId, pos));
  }
});

describe('adding a member', () => {
  it('P-055: Super Admin adds an active user with a designation; audited', async () => {
    const res = await add(SA, body(TEAM_B1));
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ userId: FREE, unitId: TEAM_B1, position: 'MEMBER' });
    expect(db.users.find((x) => x.id === FREE)!.designationId).toBe(DESIG);
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ entity: 'MEMBERSHIP', action: 'CREATE', actorId: SA });
  });

  it.each([
    ['P-058 SL Manager, own sub-team', SLM, TEAM_A1],
    ['P-060 Team Leader, own team', TL, TEAM_A1],
    ['P-062 Sales Team Lead, own team', STL, SALES_TEAM],
  ])('ADR 0112 %s: added as a member', async (_l, as, unitId) => {
    const res = await add(as, body(unitId));
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ userId: FREE, unitId, position: 'MEMBER' });
  });

  it.each([
    ['P-056 Sales Lead (legacy department Head), a sales team', SALES_LEAD, SALES_TEAM],
    ['P-057 Ops Head (legacy department Head), a sub-team', OPS_HEAD, TEAM_B1],
    ['P-061 Co-leader, own team', CO, TEAM_A1],
    ['P-059 SL Manager, another service line', SLM, TEAM_B1],
    ['P-063 Team Leader, another team', TL, TEAM_B1],
    ['P-064 Sales Team Lead, another sales team', STL, SALES_TEAM2],
    ['P-065 Ops member', MEMBER, TEAM_A1],
    ['P-065 Sales member', SMEMBER, SALES_TEAM],
    ['P-066 Viewer', VIEWER, TEAM_A1],
  ])('ADR 0112 %s: refused', async (_l, as, unitId) => {
    const res = await add(as, body(unitId));
    expect(res.status).toBe(403);
    if (as !== VIEWER) expect(res.body.message).toBe('You can add people only to the teams you lead or manage.');
    expect(db.memberships.some((m) => m.userId === FREE)).toBe(false);
  });

  it('P-067: a designation is required and must be active', async () => {
    expect((await add(SA, { userId: FREE, unitId: TEAM_A1, position: 'MEMBER' })).status).toBe(400);
    db.designations[0].isActive = false;
    expect((await add(SA, body(TEAM_A1))).status).toBe(400);
    expect((await add(SA, { ...body(TEAM_A1), designationId: u(99) })).status).toBe(400);
    expect(db.memberships.some((m) => m.userId === FREE)).toBe(false);
  });

  it('P-068: a blocked, deleted or unknown user is refused', async () => {
    expect((await add(SA, body(TEAM_A1, 'MEMBER', BLOCKED))).status).toBe(404);
    db.users.find((x) => x.id === FREE)!.deletedAt = new Date();
    expect((await add(SA, body(TEAM_A1))).status).toBe(404);
    expect((await add(SA, body(TEAM_A1, 'MEMBER', p(99)))).status).toBe(404);
  });

  it('P-069: a Team Leader cannot add a Head', async () => {
    expect((await add(TL, body(TEAM_A1, 'HEAD'))).status).toBe(403);
    expect((await add(STL, body(SALES_TEAM, 'HEAD'))).status).toBe(403);
  });

  it('P-070 (U-06): a user who already holds a membership is refused, saying where they are (409)', async () => {
    expect((await add(SA, body(TEAM_B1, 'MEMBER', MEMBER))).status).toBe(409);
  });

  it('refuses a closed unit and a malformed body', async () => {
    db.units.find((x) => x.id === TEAM_B1)!.isActive = false;
    expect((await add(SA, body(TEAM_B1))).status).toBe(403);
    expect((await add(SA, { nope: true })).status).toBe(400);
  });
});

describe('Heads and Deputies', () => {
  it('P-045: SL Manager appoints a Team Leader; the old Head becomes a member in one step', async () => {
    const res = await setPos(SLM, mid(MEMBER, TEAM_A1), 'HEAD');
    expect(res.status).toBe(200);
    expect(heads(TEAM_A1).map((m) => m.userId)).toEqual([MEMBER]);
    expect(db.memberships.find((m) => m.userId === TL)!.position).toBe('MEMBER');
    expect(db.audits).toHaveLength(2);
  });

  it('a second Head cannot exist: adding a Head replaces the old one', async () => {
    const res = await add(SA, body(TEAM_A1, 'HEAD'));
    expect(res.status).toBe(201);
    expect(heads(TEAM_A1)).toHaveLength(1);
    expect(heads(TEAM_A1)[0].userId).toBe(FREE);
    expect(db.memberships.find((m) => m.userId === TL)!.position).toBe('MEMBER');
  });

  it('a failed appointment leaves the old Head in place', async () => {
    db.audits = [];
    const before = structuredClone(db.memberships);
    const orig = fake.auditLog.create;
    let calls = 0;
    fake.auditLog.create = async (a: any) => {
      if (++calls === 2) throw new Error('audit down');
      return orig(a);
    };
    try {
      expect((await setPos(SLM, mid(MEMBER, TEAM_A1), 'HEAD')).status).toBe(500);
    } finally {
      fake.auditLog.create = orig;
    }
    expect(db.memberships).toEqual(before);
  });

  it('P-040: Super Admin appoints a Sales Team Lead; the first one stays (ADR 0099)', async () => {
    expect((await setPos(SA, mid(SMEMBER, SALES_TEAM), 'HEAD')).status).toBe(200);
    expect(heads(SALES_TEAM)).toHaveLength(2);
  });

  it('P-042 and P-043 (ADR 0018): a Sales Team Lead and the Ops Head do not appoint a Sales Team Lead', async () => {
    for (const as of [STL, OPS_HEAD]) {
      expect((await setPos(as, mid(SMEMBER, SALES_TEAM), 'HEAD')).status).toBe(403);
    }
    expect(heads(SALES_TEAM)[0].userId).toBe(STL);
  });

  it('P-046: SL Manager cannot appoint in another service line', async () => {
    expect((await setPos(SLM, mid(B1_MEMBER, TEAM_B1), 'HEAD')).status).toBe(403);
  });

  it('P-048 and P-049: a Team Leader or Co-leader cannot appoint or remove a Team Leader', async () => {
    expect((await setPos(TL, mid(MEMBER, TEAM_A1), 'HEAD')).status).toBe(403);
    expect((await setPos(CO, mid(MEMBER, TEAM_A1), 'HEAD')).status).toBe(403);
    expect((await setPos(CO, mid(TL, TEAM_A1), 'MEMBER')).status).toBe(403);
  });

  it('P-050 (ADR 0017): nobody appoints a Co-leader; a team has a Leader and members only', async () => {
    expect((await setPos(SLM, mid(MEMBER, TEAM_A1), 'DEPUTY')).status).toBe(403);
    expect((await setPos(SA, mid(MEMBER, TEAM_A1), 'DEPUTY')).status).toBe(403);
  });

  it('P-051 (U-03) and P-052 (U-04): Team Leader and Sales Lead appointing a Deputy are refused', async () => {
    expect((await setPos(TL, mid(MEMBER, TEAM_A1), 'DEPUTY')).status).toBe(403);
    expect((await setPos(SALES_LEAD, mid(SMEMBER, SALES_TEAM), 'DEPUTY')).status).toBe(403);
  });

  it('P-054: members and Viewers cannot appoint', async () => {
    for (const as of [MEMBER, SMEMBER, VIEWER]) {
      expect((await setPos(as, mid(MEMBER, TEAM_A1), 'DEPUTY')).status).toBe(403);
    }
  });

  it('refuses an unchanged position and a bad position', async () => {
    expect((await setPos(SA, mid(MEMBER, TEAM_A1), 'MEMBER')).status).toBe(403);
    expect((await setPos(SA, mid(MEMBER, TEAM_A1), 'BOSS')).status).toBe(400);
  });
});

describe('self, equal and higher positions', () => {
  it('P-079 and P-080: nobody changes their own position', async () => {
    expect((await setPos(SALES_LEAD, mid(SALES_LEAD, SALES), 'MEMBER')).status).toBe(403);
    expect((await setPos(TL, mid(TL, TEAM_A1), 'MEMBER')).status).toBe(403);
    db.memberships.push(member(SA, TEAM_B1, 'MEMBER'));
    expect((await setPos(SA, mid(SA, TEAM_B1), 'DEPUTY')).status).toBe(403);
    expect((await remove(SALES_LEAD, mid(SALES_LEAD, SALES))).status).toBe(403);
  });

  it('P-081: a Co-leader cannot change or remove the Team Leader', async () => {
    expect((await setPos(CO, mid(TL, TEAM_A1), 'MEMBER')).status).toBe(403);
    expect((await remove(CO, mid(TL, TEAM_A1))).status).toBe(403);
  });

  it('P-082: a Co-leader cannot change or remove another Co-leader', async () => {
    expect((await setPos(CO, mid(CO2, TEAM_A1), 'MEMBER')).status).toBe(403);
    expect((await remove(CO, mid(CO2, TEAM_A1))).status).toBe(403);
  });

  it('a manager cannot touch an equal Head', async () => {
    expect((await setPos(SLM, mid(OPS_HEAD, OPS), 'MEMBER')).status).toBe(403);
    expect((await remove(SLM, mid(OPS_HEAD, OPS))).status).toBe(403);
  });

  it('nobody acts on a Super Admin', async () => {
    db.memberships.push(member(SA, TEAM_B1, 'MEMBER'));
    expect((await remove(SA, mid(SA, TEAM_B1))).status).toBe(403);
    expect((await remove(SALES_LEAD, mid(SA, TEAM_B1))).status).toBe(403);
  });
});

describe('removing a member', () => {
  it('P-071: Super Admin removes anyone below; audited', async () => {
    const id = mid(MEMBER, TEAM_A1);
    expect((await remove(SA, id)).status).toBe(200);
    expect(db.memberships.some((m) => m.id === id)).toBe(false);
    expect(db.audits[0]).toMatchObject({ entity: 'MEMBERSHIP', action: 'DELETE', actorId: SA });
  });

  it('P-072: Sales Lead removes a lower position in a sales unit', async () => {
    expect((await remove(SALES_LEAD, mid(SMEMBER, SALES_TEAM))).status).toBe(200);
    expect((await remove(SALES_LEAD, mid(STL, SALES_TEAM))).status).toBe(200);
  });

  it('P-072: Sales Lead cannot remove an Ops member', async () => {
    expect((await remove(SALES_LEAD, mid(MEMBER, TEAM_A1))).status).toBe(403);
  });

  it('P-073 (ADR 0018): the Manager and the department Head remove people below them', async () => {
    expect((await remove(SLM, mid(MEMBER, TEAM_A1))).status).toBe(200);
    expect((await remove(OPS_HEAD, mid(TL, TEAM_A1))).status).toBe(200);
  });

  it('ADR 0077: a Team Lead removes a plain member of their own team only; a Co-leader removes nobody', async () => {
    for (const as of [CO, STL]) {
      expect((await remove(as, mid(MEMBER, TEAM_A1))).status).toBe(403);
    }
    expect((await remove(TL, mid(B1_MEMBER, TEAM_B1))).status).toBe(403);
    expect((await remove(TL, mid(CO, TEAM_A1))).status).toBe(403);
    expect((await remove(TL, mid(MEMBER, TEAM_A1))).status).toBe(200);
    expect((await remove(STL, mid(SMEMBER, SALES_TEAM))).status).toBe(200);
  });

  it('P-075: members and Viewers are refused', async () => {
    for (const as of [MEMBER, SMEMBER, VIEWER]) {
      expect((await remove(as, mid(B1_MEMBER, TEAM_B1))).status).toBe(403);
    }
  });

  it('a malformed or unknown id gives 404', async () => {
    expect((await remove(SA, 'nope')).status).toBe(404);
    expect((await remove(SA, p(99))).status).toBe(404);
  });
});

describe('moving a member', () => {
  it('P-076 (U-08): refused for everyone while undecided', async () => {
    for (const as of [SA, SLM, OPS_HEAD, TL, SALES_LEAD]) {
      expect((await move(as, mid(MEMBER, TEAM_A1), TEAM_B1)).status).toBe(403);
    }
    expect(hook).not.toHaveBeenCalled();
  });

  it('keeps the membership row, audits, and calls the hook', async () => {
    moveAllowed.value = true;
    const id = mid(MEMBER, TEAM_A1);
    const res = await move(SA, id, TEAM_B1);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id, unitId: TEAM_B1, position: 'MEMBER' });
    expect(db.audits[0]).toMatchObject({ entity: 'MEMBERSHIP', action: 'UPDATE' });
    expect(hook).toHaveBeenCalledWith(expect.anything(), { userId: MEMBER, fromUnitId: TEAM_A1, toUnitId: TEAM_B1, actorId: expect.any(String) });
  });

  it('refuses a non-team target, a Head, and a failing hook rolls the move back', async () => {
    moveAllowed.value = true;
    expect((await move(SA, mid(MEMBER, TEAM_A1), LINE_B)).status).toBe(400);
    expect((await move(SA, mid(TL, TEAM_A1), TEAM_B1)).status).toBe(400);
    hook.mockRejectedValueOnce(new Error('assignments check failed'));
    expect((await move(SA, mid(MEMBER, TEAM_A1), TEAM_B1)).status).toBe(500);
    expect(db.memberships.find((m) => m.userId === MEMBER)!.unitId).toBe(TEAM_A1);
    expect(db.audits).toHaveLength(0);
  });
});

describe('candidate search', () => {
  const search = (as: string, q: string, teamId?: string) =>
    request(app).get('/api/v1/memberships/candidates').query(teamId ? { q, teamId } : { q }).set('Authorization', auth(as));

  it('finds active users by name or employee ID, without email', async () => {
    const res = await search(SA, 'Person 011');
    expect(res.status).toBe(200);
    expect(res.body.data.map((x: any) => x.id)).toEqual([FREE]);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['employeeId', 'fullName', 'id', 'isManager', 'leadsTeam']);
  });

  it('ADR 0146: marks Operations Managers and the Operation team a person leads', async () => {
    const one = async (q: string) => (await search(SA, q)).body.data[0];
    expect(await one('Person 004')).toMatchObject({ id: SLM, isManager: true, leadsTeam: null });
    expect(await one('Person 005')).toMatchObject({ id: TL, isManager: false, leadsTeam: 'Team A1' });
    expect(await one('Person 011')).toMatchObject({ isManager: false, leadsTeam: null });
    // A Sales Team Lead leads no Operation team.
    expect(await one('Person 007')).toMatchObject({ id: STL, isManager: false, leadsTeam: null });
    expect((await add(SA, body(TEAM_A1, 'HEAD', SLM))).status).toBe(201);
    expect(await one('Person 004')).toMatchObject({ isManager: true, leadsTeam: 'Team A1' });
  });

  it("offers a team's own members (not its Lead) when picking that team's Lead, and only then", async () => {
    const member = db.memberships.find((m) => m.unitId === TEAM_A1 && m.position === 'MEMBER')!;
    const name = `Person ${member.userId.slice(-3)}`;
    // ADR 0102: with no team there is nobody to add, so the search is refused; a Leader changes no Lead.
    expect((await search(SLM, name)).status).toBe(403);
    expect((await search(TL, name, TEAM_A1)).status).toBe(403);
    expect((await search(SLM, name, TEAM_B1)).status).toBe(403);
    // Someone in no team yet is not offered: that is adding a person.
    expect((await search(SLM, 'Person 011', TEAM_A1)).body.data).toEqual([]);
    expect((await search(SLM, name, TEAM_A1)).body.data.map((x: any) => x.id)).toContain(member.userId);
    const head = db.memberships.find((m) => m.unitId === TEAM_A1 && m.position === 'HEAD')!;
    expect((await search(SLM, `Person ${head.userId.slice(-3)}`, TEAM_A1)).body.data.map((x: any) => x.id)).not.toContain(head.userId);
    // Someone in another team is still left out.
    const other = db.memberships.find((m) => m.unitId === TEAM_B1)!;
    expect((await search(SLM, `Person ${other.userId.slice(-3)}`, TEAM_A1)).body.data.map((x: any) => x.id)).not.toContain(other.userId);
  });

  it('does not list blocked users', async () => {
    expect((await search(SA, 'Person 012')).body.data).toEqual([]);
  });

  it('is refused for members and short queries', async () => {
    expect((await search(MEMBER, 'Person')).status).toBe(403);
    expect((await search(SA, 'a')).status).toBe(400);
  });
});

describe('an Operations Manager who also leads a team', () => {
  it('the Super Admin makes the Manager HEAD of a team of their line: the old Head becomes a Member, the line post stays', async () => {
    const res = await add(SA, body(TEAM_A1, 'HEAD', SLM));
    expect(res.status).toBe(201);
    expect(heads(TEAM_A1).map((m) => m.userId)).toEqual([SLM]);
    expect(db.memberships.find((m) => m.userId === TL && m.unitId === TEAM_A1)?.position).toBe('MEMBER');
    expect(db.memberships.find((m) => m.userId === SLM && m.unitId === LINE_A)?.position).toBe('HEAD');
  });

  it('refuses the Manager as a plain Member of a team, and a member of another team as HEAD', async () => {
    expect((await add(SA, body(TEAM_A1, 'MEMBER', SLM))).status).toBe(409);
    expect((await add(SA, body(TEAM_A1, 'HEAD', B1_MEMBER))).status).toBe(409);
    expect((await add(SA, body(SALES_TEAM, 'HEAD', SLM))).status).toBe(409);
    expect(heads(TEAM_A1).map((m) => m.userId)).toEqual([TL]);
  });

  it('the team post cannot be turned into Member; removing it leaves the line post', async () => {
    expect((await add(SA, body(TEAM_A1, 'HEAD', SLM))).status).toBe(201);
    expect((await setPos(SA, mid(SLM, TEAM_A1), 'MEMBER')).status).toBe(403);
    const res = await remove(SA, mid(SLM, TEAM_A1));
    expect(res.status).toBeLessThan(300);
    expect(db.memberships.filter((m) => m.userId === SLM).map((m) => [m.unitId, m.position])).toEqual([[LINE_A, 'HEAD']]);
  });

  it('when someone else becomes HEAD later, the Manager leaves the team instead of becoming a Member', async () => {
    expect((await add(SA, body(TEAM_A1, 'HEAD', SLM))).status).toBe(201);
    expect((await setPos(SA, mid(TL, TEAM_A1), 'HEAD')).status).toBeLessThan(300);
    expect(heads(TEAM_A1).map((m) => m.userId)).toEqual([TL]);
    expect(db.memberships.filter((m) => m.userId === SLM).map((m) => [m.unitId, m.position])).toEqual([[LINE_A, 'HEAD']]);
  });
});

describe('the line post of a Manager who leads a team (ADR 0146)', () => {
  it('removing or demoting the only line post is refused with what to do first, until the team post is gone', async () => {
    expect((await add(SA, body(TEAM_A1, 'HEAD', SLM))).status).toBe(201);
    const rm = await remove(SA, mid(SLM, LINE_A));
    expect(rm.status).toBe(409);
    expect(rm.body.message).toBe('Remove their team Lead posts first.');
    const demote = await setPos(SA, mid(SLM, LINE_A), 'MEMBER');
    expect(demote.status).toBe(409);
    expect(demote.body.message).toBe('Remove their team Lead posts first.');
    // Someone who may not act on the line post learns nothing more.
    expect((await remove(TL, mid(SLM, LINE_A))).status).toBe(403);
    expect((await remove(SA, mid(SLM, TEAM_A1))).status).toBeLessThan(300);
    expect((await remove(SA, mid(SLM, LINE_A))).status).toBeLessThan(300);
  });
});

describe('a team Lead made Operations Manager (ADR 0146)', () => {
  it('the Super Admin adds the team Lead as Head of a line: the team Lead post stays', async () => {
    const res = await add(SA, body(LINE_B, 'HEAD', TL));
    expect(res.status).toBe(201);
    expect(db.memberships.filter((m) => m.userId === TL).map((m) => [m.unitId, m.position]).sort()).toEqual(
      [[LINE_B, 'HEAD'], [TEAM_A1, 'HEAD']].sort(),
    );
  });

  it('a plain team Member or Deputy is still refused as a line Head', async () => {
    expect((await add(SA, body(LINE_B, 'HEAD', B1_MEMBER))).status).toBe(409);
    expect((await add(SA, body(LINE_B, 'HEAD', CO))).status).toBe(409);
  });

  it('changing the team Lead later: he leaves the team and stays Manager', async () => {
    expect((await add(SA, body(LINE_B, 'HEAD', TL))).status).toBe(201);
    expect((await setPos(SA, mid(MEMBER, TEAM_A1), 'HEAD')).status).toBe(200);
    expect(db.memberships.filter((m) => m.userId === TL).map((m) => [m.unitId, m.position])).toEqual([[LINE_B, 'HEAD']]);
  });
});

describe('a new Head of a team with no Head joins its client chats right away', () => {
  it('a hand-over from an old Head does not run it (the hand-over moves the chats)', async () => {
    expect((await setPos(SA, mid(MEMBER, TEAM_A1), 'HEAD')).status).toBe(200);
    expect(resync).not.toHaveBeenCalled();
  });

  it('changePosition and addMember on a team with no Head run the client resync after the commit', async () => {
    db.memberships = db.memberships.filter((m) => !(m.userId === TL && m.unitId === TEAM_A1));
    expect((await setPos(SA, mid(MEMBER, TEAM_A1), 'HEAD')).status).toBe(200);
    expect(resync).toHaveBeenCalledWith('client-a1');
    resync.mockClear();
    db.memberships = db.memberships.filter((m) => m.userId !== MEMBER);
    expect((await add(SA, body(TEAM_A1, 'HEAD'))).status).toBe(201);
    expect(resync).toHaveBeenCalledWith('client-a1');
  });
});
