import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// T-283: the shift capability flags on GET /auth/me/access, per role.
const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { user: null as Row | null };
  const fake: Row = {
    user: {
      findUnique: async () => (db.user ? { ...db.user, toolPermissions: [], complaintManager: null } : null),
    },
    // The Ops desk flag asks whether the caller stands in for an away Lead today: nobody does here.
    leadBackup: { findMany: async () => [] },
    membership: { findMany: async () => [] },
    orgUnit: {
      findMany: async () => [
        { id: 'sales-dept', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: 'sales-team', type: 'TEAM', departmentKind: null, parentId: 'sales-dept', isActive: true },
        { id: 'bdt-dept', type: 'DEPARTMENT', departmentKind: 'BDT', parentId: null, isActive: true },
        { id: 'ops-line', type: 'SERVICE_LINE', departmentKind: null, parentId: 'ops-dept', isActive: true },
        { id: 'ops-dept', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
        { id: 'ops-team', type: 'TEAM', departmentKind: null, parentId: 'ops-dept', isActive: true },
      ],
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const ID = '20000000-0000-4000-8000-000000000002';
const auth = `Bearer ${jwt.sign({ userId: ID, sessionVersion: 0 }, 'test_access_secret')}`;
const as = (systemRole: string, memberships: { unitId: string; position: string }[]) => {
  db.user = { id: ID, employeeId: 'E2', fullName: 'Rina', systemRole, accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null, memberships };
};
const flags = async () => {
  const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
  expect(res.status).toBe(200);
  const c = res.body.data.capabilities;
  return { hold: c.canHoldProfiles, edit: c.canEditShifts, live: c.canSeeLiveProfiles, lead: c.isTeamLead, board: c.canSeeProfilesBoard };
};

beforeEach(() => invalidateOrgTree());

describe('GET /auth/me/access shift flags', () => {
  it('Sales team member: may hold, nothing else, and no Profiles board (ADR 0102)', async () => {
    as('USER', [{ unitId: 'sales-team', position: 'MEMBER' }]);
    expect(await flags()).toEqual({ hold: true, edit: false, live: false, lead: false, board: false });
  });

  it('Sales team Lead: holds, sees Live profiles, is a team lead', async () => {
    as('USER', [{ unitId: 'sales-team', position: 'HEAD' }]);
    expect(await flags()).toEqual({ hold: true, edit: false, live: true, lead: true, board: true });
  });

  it('Sales Manager above the team: edits shifts and sees Live profiles, does not hold', async () => {
    as('USER', [{ unitId: 'sales-dept', position: 'MANAGER' }]);
    expect(await flags()).toEqual({ hold: false, edit: true, live: true, lead: false, board: true });
  });

  it('Ops team member: none', async () => {
    as('USER', [{ unitId: 'ops-team', position: 'MEMBER' }]);
    expect(await flags()).toEqual({ hold: false, edit: false, live: false, lead: false, board: false });
  });

  it('Ops team Head: a team lead, but no shift flags', async () => {
    as('USER', [{ unitId: 'ops-team', position: 'HEAD' }]);
    expect(await flags()).toEqual({ hold: false, edit: false, live: false, lead: true, board: false });
  });

  it('Super Admin: edits shifts and sees Live profiles, does not hold', async () => {
    as('SUPER_ADMIN', []);
    expect(await flags()).toEqual({ hold: false, edit: true, live: true, lead: false, board: true });
  });

  it('Viewer in a Sales team: none', async () => {
    as('VIEWER', [{ unitId: 'sales-team', position: 'HEAD' }]);
    const f = await flags();
    expect([f.hold, f.edit, f.live, f.board]).toEqual([false, false, false, false]);
  });
});

describe('GET /auth/me/access: role, adding people and the board per role (ADR 0102)', () => {
  it.each([
    ['Super Admin', 'SUPER_ADMIN', [], 'SUPER_ADMIN', true, true, true],
    ['Viewer', 'VIEWER', [], 'VIEWER', false, false, true],
    ['Ops Manager', 'USER', [{ unitId: 'ops-line', position: 'HEAD' }], 'OPS_MANAGER', false, false, false],
    ['Ops Leader', 'USER', [{ unitId: 'ops-team', position: 'HEAD' }], 'OPS_LEADER', false, false, false],
    ['Ops Member', 'USER', [{ unitId: 'ops-team', position: 'MEMBER' }], 'OPS_MEMBER', false, false, false],
    ['Sales Leader', 'USER', [{ unitId: 'sales-team', position: 'HEAD' }], 'SALES_LEADER', false, true, true],
    ['Sales Member', 'USER', [{ unitId: 'sales-team', position: 'MEMBER' }], 'SALES_MEMBER', false, false, false],
    ['BDT Manager', 'USER', [{ unitId: 'bdt-dept', position: 'MANAGER' }], 'BDT', false, false, false],
    ['nobody', 'USER', [], 'NONE', false, false, false],
  ])('%s', async (_l, systemRole, memberships, flowRole, add, board, stations) => {
    as(systemRole, memberships);
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    expect(res.status).toBe(200);
    const { capabilities: c } = res.body.data;
    expect([res.body.data.flowRole, c.canAddPeople, c.canSeeProfilesBoard, c.canOpenStations]).toEqual([flowRole, add, board, stations]);
  });
});
