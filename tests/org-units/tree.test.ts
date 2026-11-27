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
                  user: { id: user.id, employeeId: user.employeeId, fullName: user.fullName, designation: { name: 'Agent' } },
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
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|secret@example|email/i);
  });

  it('gives a plain member no management flags', async () => {
    const { me, units } = (await get(2)).body.data;
    expect(me).toMatchObject({ canInvite: false, canListUsers: false, canBlock: false, canGrantTools: false, canRestore: false });
    expect(units.every((u: any) => u.canManage === false)).toBe(true);
  });

  it('lets a team head invite and list users but not block or grant tools', async () => {
    const { me, units } = (await get(3)).body.data;
    expect(me).toMatchObject({ canInvite: true, canListUsers: true, canBlock: false, canGrantTools: false, canRestore: false });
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
});
