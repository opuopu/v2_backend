import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the Prisma calls of requireActor and the tool permission routes.
const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    units: [] as Row[],
    memberships: [] as Row[],
    perms: [] as Row[],
    audits: [] as Row[],
  };
  const memsOf = (u: Row) => db.memberships.filter((m) => m.userId === u.id);
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        if (!u) return null;
        return {
          ...u,
          memberships: memsOf(u).map((m) => ({ unitId: m.unitId, position: m.position })),
          toolPermissions: db.perms.filter((x) => x.userId === u.id).map((x) => ({ permission: x.permission })),
          complaintManager: null,
        };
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
    userToolPermission: {
      findMany: async ({ where }: Row) =>
        db.perms
          .filter((x) => x.userId === where.userId)
          .sort((a, b) => a.permission.localeCompare(b.permission))
          .map((x) => ({ permission: x.permission, createdAt: x.createdAt })),
      findUnique: async ({ where }: Row) => {
        const k = where.userId_permission;
        const hit = db.perms.find((x) => x.userId === k.userId && x.permission === k.permission);
        return hit ? { id: hit.id } : null;
      },
      create: async ({ data }: Row) => {
        db.perms.push({ id: `p${db.perms.length}`, createdAt: new Date(), ...data });
        return { id: 'x' };
      },
      deleteMany: async ({ where }: Row) => {
        const before = db.perms.length;
        db.perms = db.perms.filter((x) => !(x.userId === where.userId && x.permission === where.permission));
        return { count: before - db.perms.length };
      },
    },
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
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { hasToolPermission } from '../../src/lib/toolPermission';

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
const B_MEMBER = p(17);
const SPLIT_A_B = p(15);
const DELETED = p(18);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const put = (as: string, id: string, perm: string) =>
  request(app).put(`/api/v1/tool-permissions/${id}/${perm}`).set('Authorization', auth(as));
const del = (as: string, id: string, perm: string) =>
  request(app).delete(`/api/v1/tool-permissions/${id}/${perm}`).set('Authorization', auth(as));
const get = (as: string, id: string) =>
  request(app).get(`/api/v1/tool-permissions/${id}`).set('Authorization', auth(as));

const person = (id: string, systemRole = 'USER') => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null as Date | null,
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
  db.audits = [];
  db.perms = [];
  db.users = [
    person(SA, 'SUPER_ADMIN'),
    ...[SALES_LEAD, OPS_HEAD, SLM, SLM_B, TL, CO, STL, MEMBER, SMEMBER, B_MEMBER, SPLIT_A_B].map((id) => person(id)),
    person(VIEWER, 'VIEWER'),
    { ...person(DELETED), deletedAt: new Date() },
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
  ] as const) {
    db.memberships.push({ id: `40000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, userId, unitId, position });
  }
});

describe('grant', () => {
  it('P-108: Super Admin grants any permission, with an audit row', async () => {
    const res = await put(SA, MEMBER, 'ISSUE_CREATE');
    expect(res.status).toBe(200);
    expect(db.perms).toEqual([
      expect.objectContaining({ userId: MEMBER, permission: 'ISSUE_CREATE', grantedById: SA }),
    ]);
    expect(db.audits).toEqual([
      expect.objectContaining({ entity: 'TOOL_PERMISSION', entityId: MEMBER, action: 'CREATE', actorId: SA }),
    ]);
  });

  it('P-109: Sales Lead grants to a user fully in Sales', async () => {
    expect((await put(SALES_LEAD, SMEMBER, 'UPDATE_SHEET_CREATE')).status).toBe(200);
  });

  it('P-110: Ops Head grants to a user fully under Operation', async () => {
    expect((await put(OPS_HEAD, MEMBER, 'UPDATE_SHEET_DONE')).status).toBe(200);
  });

  it('P-111: SL Manager grants to a user fully in own service line', async () => {
    expect((await put(SLM, MEMBER, 'ISSUE_UPDATE')).status).toBe(200);
  });

  it('P-112: SL Manager is refused when the target also sits outside the line', async () => {
    expect((await put(SLM, SPLIT_A_B, 'ISSUE_UPDATE')).status).toBe(403);
    expect(db.perms).toHaveLength(0);
  });

  it('P-113: SL Manager is refused for a user only in another line', async () => {
    expect((await put(SLM, B_MEMBER, 'ISSUE_UPDATE')).status).toBe(403);
  });

  it('P-114, P-115, P-116: Team Leader, Co-leader and Sales Team Lead are refused', async () => {
    expect((await put(TL, MEMBER, 'ISSUE_CREATE')).status).toBe(403);
    expect((await put(CO, MEMBER, 'ISSUE_CREATE')).status).toBe(403);
    expect((await put(STL, SMEMBER, 'ISSUE_CREATE')).status).toBe(403);
    expect(db.perms).toHaveLength(0);
  });

  it('P-117: a plain member is refused', async () => {
    expect((await put(MEMBER, SPLIT_A_B, 'ISSUE_CREATE')).status).toBe(403);
  });

  it('P-118: a Viewer is refused', async () => {
    expect((await put(VIEWER, MEMBER, 'ISSUE_CREATE')).status).toBe(403);
  });

  it('U-12 and U-13: a Head cannot grant to self or to a higher position', async () => {
    expect((await put(SLM, SLM, 'ISSUE_CREATE')).status).toBe(403);
    expect((await put(SLM, OPS_HEAD, 'ISSUE_CREATE')).status).toBe(403);
  });

  it('granting twice changes nothing and writes one audit row', async () => {
    await put(SA, MEMBER, 'ISSUE_CREATE');
    expect((await put(SA, MEMBER, 'ISSUE_CREATE')).status).toBe(200);
    expect(db.perms).toHaveLength(1);
    expect(db.audits).toHaveLength(1);
  });

  it('an unknown permission is 400, a deleted user 404, a Viewer target 409', async () => {
    expect((await put(SA, MEMBER, 'EVERYTHING')).status).toBe(400);
    expect((await put(SA, DELETED, 'ISSUE_CREATE')).status).toBe(404);
    expect((await put(SA, VIEWER, 'ANNOUNCEMENT_CREATE')).status).toBe(409);
  });

  it('a request without a session is 401', async () => {
    const res = await request(app).put(`/api/v1/tool-permissions/${MEMBER}/ISSUE_CREATE`);
    expect(res.status).toBe(401);
  });
});

describe('revoke', () => {
  beforeEach(async () => {
    await put(SA, MEMBER, 'ISSUE_CREATE');
    db.audits = [];
  });

  it('Super Admin revokes, with an audit row', async () => {
    expect((await del(SA, MEMBER, 'ISSUE_CREATE')).status).toBe(200);
    expect(db.perms).toHaveLength(0);
    expect(db.audits).toEqual([
      expect.objectContaining({ entity: 'TOOL_PERMISSION', entityId: MEMBER, action: 'DELETE', actorId: SA }),
    ]);
  });

  it('U-14: a Head and a Team Leader are refused', async () => {
    expect((await del(SLM, MEMBER, 'ISSUE_CREATE')).status).toBe(403);
    expect((await del(TL, MEMBER, 'ISSUE_CREATE')).status).toBe(403);
    expect(db.perms).toHaveLength(1);
  });

  it('revoking a permission not held writes no audit row', async () => {
    expect((await del(SA, MEMBER, 'ISSUE_UPDATE')).status).toBe(200);
    expect(db.audits).toHaveLength(0);
  });
});

describe('list', () => {
  it('a Head in scope, Super Admin and the user themselves can read; others cannot', async () => {
    await put(SA, MEMBER, 'ISSUE_CREATE');
    const asHead = await get(SLM, MEMBER);
    expect(asHead.status).toBe(200);
    expect(asHead.body.data.map((d: any) => d.permission)).toEqual(['ISSUE_CREATE']);
    expect((await get(SA, MEMBER)).status).toBe(200);
    expect((await get(MEMBER, MEMBER)).status).toBe(200);
    expect((await get(TL, MEMBER)).status).toBe(403);
    expect((await get(SLM_B, MEMBER)).status).toBe(403);
  });
});

describe('hasToolPermission', () => {
  const actorFor = async (id: string) => {
    const user = await fake.user.findUnique({ where: { id } });
    return {
      id,
      systemRole: user.systemRole,
      accountStatus: 'ACTIVE',
      deleted: false,
      memberships: user.memberships,
      toolPermissions: user.toolPermissions.map((t: any) => t.permission),
      isComplaintManager: false,
    };
  };

  it('reflects a grant and then a revoke', async () => {
    expect(hasToolPermission(await actorFor(MEMBER), 'ANNOUNCEMENT_CREATE')).toBe(false);
    await put(SA, MEMBER, 'ANNOUNCEMENT_CREATE');
    expect(hasToolPermission(await actorFor(MEMBER), 'ANNOUNCEMENT_CREATE')).toBe(true);
    expect(hasToolPermission(await actorFor(MEMBER), 'ISSUE_CREATE')).toBe(false);
    await del(SA, MEMBER, 'ANNOUNCEMENT_CREATE');
    expect(hasToolPermission(await actorFor(MEMBER), 'ANNOUNCEMENT_CREATE')).toBe(false);
  });
});
