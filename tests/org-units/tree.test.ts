import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], units: [] as Row[], memberships: [] as Row[] };
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        if (!u) return null;
        return { ...u, memberships: db.memberships.filter((m) => m.userId === u.id), toolPermissions: [], complaintManager: null };
      },
      findMany: async ({ where }: Row) =>
        db.users
          .filter((u) => u.systemRole === where.systemRole && u.deletedAt === null)
          .map((u) => ({ id: u.id, fullName: u.fullName, employeeId: u.employeeId })),
    },
    orgUnit: {
      findMany: async ({ where }: Row = {}) =>
        db.units
          .filter((u) => !where || u.isActive === where.isActive)
          .map((u) => ({
            id: u.id,
            name: u.name,
            type: u.type,
            departmentKind: u.departmentKind,
            parentId: u.parentId,
            isActive: u.isActive,
            memberships: db.memberships
              .filter((m) => m.unitId === u.id)
              .map((m) => {
                const user = db.users.find((x) => x.id === m.userId)!;
                // Only what the route selects: no email, hash or phone.
                return {
                  id: m.id,
                  position: m.position,
                  user: {
                    id: user.id,
                    employeeId: user.employeeId,
                    email: user.email,
                    fullName: user.fullName,
                    systemRole: user.systemRole,
                    accountStatus: user.accountStatus,
                    mustChangePassword: false,
                    lastLoginAt: null,
                    designation: { name: 'Agent' },
                    memberships: db.memberships.filter((x) => x.userId === user.id).map((x) => ({ unitId: x.unitId, position: x.position })),
                  },
                };
              }),
          })),
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const uid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DEPT = uid(100);
const TEAM = uid(101);
const auth = (n: number) => `Bearer ${jwt.sign({ userId: uid(n), sessionVersion: 0 }, 'test_access_secret')}`;
const user = (n: number, systemRole = 'USER', extra: Record<string, unknown> = {}) => ({
  id: uid(n),
  employeeId: `E${n}`,
  fullName: `Person ${n}`,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
  email: 'secret@example.com',
  passwordHash: 'hash',
  ...extra,
});

beforeEach(() => {
  invalidateOrgTree();
  db.units = [
    { id: DEPT, name: 'Sales', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
    { id: TEAM, name: 'Team A', type: 'TEAM', departmentKind: null, parentId: DEPT, isActive: true },
    { id: uid(102), name: 'Closed team', type: 'TEAM', departmentKind: null, parentId: DEPT, isActive: false },
  ];
  db.users = [user(1, 'SUPER_ADMIN'), user(2), user(3), user(4, 'VIEWER')];
  db.memberships = [
    { id: uid(201), userId: uid(2), unitId: TEAM, position: 'MEMBER' },
    { id: uid(202), userId: uid(3), unitId: TEAM, position: 'HEAD' },
  ];
});

const get = (n: number) => request(app).get('/api/v1/org-units/tree').set('Authorization', auth(n));

describe('GET /org-units/tree', () => {
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/org-units/tree')).status).toBe(401);
  });

  it('lists open units with members, Head first, and never leaks private fields', async () => {
    const res = await get(2);
    expect(res.status).toBe(200);
    expect(res.body.data.units.map((u: any) => u.name)).toEqual(['Sales', 'Team A']);
    const team = res.body.data.units.find((u: any) => u.id === TEAM);
    expect(team.members.map((m: any) => m.position)).toEqual(['HEAD', 'MEMBER']);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|secret@example/i);
    // A plain member sees no email or employee ID of others (ADR 0036): the fields are present but null.
    expect(team.members.every((m: any) => m.email === null && m.employeeId === null)).toBe(true);
  });

  it('gives a plain member no management flags', async () => {
    const { me, units } = (await get(2)).body.data;
    expect(me).toMatchObject({ canInvite: false, canListUsers: false, canBlock: false, canGrantTools: false, canRestore: false });
    expect(units.every((u: any) => u.canManage === false)).toBe(true);
  });

  it('lets a team head list users and block their members (ADR 0112) but not invite (ADR 0102) or grant tools', async () => {
    const { me, units } = (await get(3)).body.data;
    expect(me).toMatchObject({ canInvite: false, canListUsers: true, canBlock: true, canGrantTools: false, canRestore: false });
    expect(units.find((u: any) => u.id === TEAM).canManage).toBe(true);
    expect(units.find((u: any) => u.id === DEPT).canManage).toBe(false);
  });

  it('gives Super Admin every flag', async () => {
    const { me } = (await get(1)).body.data;
    expect(me).toMatchObject({ canInvite: true, canListUsers: true, canBlock: true, canGrantTools: true, canRestore: true, canEditDesignations: true });
  });

  it('lets a Viewer read the tree with no action flags', async () => {
    const res = await get(4);
    expect(res.status).toBe(200);
    expect(res.body.data.me).toMatchObject({ canInvite: false, canBlock: false, canGrantTools: false, canRestore: false });
  });

  it('still gives a plain member the full tree with parents and super admins (other screens need it)', async () => {
    const { units, superAdmins } = (await get(2)).body.data;
    expect(units.find((u: any) => u.id === TEAM).parentId).toBe(DEPT);
    expect(superAdmins.map((a: any) => a.id)).toEqual([uid(1)]);
  });
});

describe('GET /org-units/team (T-130)', () => {
  const SL = uid(110);
  const TB = uid(111);
  const TC = uid(112);
  const team = (n: number) => request(app).get('/api/v1/org-units/team').set('Authorization', auth(n));
  const ids = (res: any) => res.body.data.units.map((u: any) => u.id).sort();

  beforeEach(() => {
    db.units.push(
      { id: SL, name: 'Sales sub', type: 'SERVICE_LINE', departmentKind: null, parentId: DEPT, isActive: true },
      { id: TB, name: 'Team B', type: 'TEAM', departmentKind: null, parentId: SL, isActive: true },
      { id: TC, name: 'Team C', type: 'TEAM', departmentKind: null, parentId: DEPT, isActive: true },
    );
    db.users.push(user(5), user(6, 'USER', { accountStatus: 'BLOCKED' }));
    db.memberships.push(
      { id: uid(203), userId: uid(5), unitId: SL, position: 'HEAD' },
      { id: uid(204), userId: uid(6), unitId: DEPT, position: 'HEAD' },
    );
  });

  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/org-units/team')).status).toBe(401);
  });

  it('gives Super Admin and Viewer every open unit and the super admins', async () => {
    for (const n of [1, 4]) {
      const res = await team(n);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual([DEPT, TEAM, SL, TB, TC].sort());
      expect(res.body.data.superAdmins.map((a: any) => a.id)).toEqual([uid(1)]);
    }
  });

  it('gives a Manager their sub-department and its teams, parent cut, no super admins, flags as today', async () => {
    const res = await team(5);
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([SL, TB].sort());
    const units = res.body.data.units;
    expect(units.find((u: any) => u.id === SL).parentId).toBeNull();
    expect(units.find((u: any) => u.id === TB).parentId).toBe(SL);
    expect(res.body.data.superAdmins).toEqual([]);
    // ADR 0081: the Head of a Sales sub-department adds teams in it.
    expect(units.find((u: any) => u.id === SL)).toMatchObject({ canManage: true, canAddTeam: true, canEdit: false });
    expect(units.find((u: any) => u.id === TB)).toMatchObject({ canManage: true, canEdit: true, canRemoveMembers: true });
  });

  it('gives a Team Leader only their own team', async () => {
    const res = await team(3);
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([TEAM]);
    expect(res.body.data.units[0].parentId).toBeNull();
    expect(res.body.data.units[0].members.map((m: any) => m.position)).toEqual(['HEAD', 'MEMBER']);
    // ADR 0099: the department is outside the Lead's view, but its side is still sent.
    expect(res.body.data.units[0]).toMatchObject({ departmentKind: null, side: db.units.find((u: any) => u.id === DEPT)!.departmentKind });
    expect(res.body.data.units[0].side).toBeTruthy();
  });

  it('refuses a plain member and a blocked account', async () => {
    expect((await team(2)).status).toBe(403);
    expect((await team(6)).status).not.toBe(200);
  });
});
