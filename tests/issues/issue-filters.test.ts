import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    projects: [] as Row[],
    issues: [] as Row[],
    views: [] as Row[],
  };
  let seq = 0;
  const id = () => `96000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const safe = (userId: string) => ({ id: userId, employeeId: 'E', fullName: 'U', designation: null, memberships: [] });

  // Evaluates the part of a Prisma "where" that the issue list builds.
  const matches = (i: Row, where: Row | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]: [string, any]) => {
      if (key === 'AND') return (cond as Row[]).every((c) => matches(i, c));
      if (key === 'OR') return (cond as Row[]).some((c) => matches(i, c));
      if (key === 'project') {
        const p = db.projects.find((x) => x.id === i.projectId);
        return !!p && matches(p, cond);
      }
      if (key === 'profile') return !!i.profile && matches(i.profile, cond);
      if (cond === null) return i[key] === null;
      if (cond && typeof cond === 'object' && ('gte' in cond || 'lt' in cond))
        return (!cond.gte || i[key] >= cond.gte) && (!cond.lt || i[key] < cond.lt);
      if (cond && typeof cond === 'object' && 'not' in cond) return i[key] !== cond.not;
      if (cond && typeof cond === 'object' && 'some' in cond) return ((i[key] ?? []) as Row[]).some((x) => matches(x, cond.some));
      if (cond && typeof cond === 'object' && 'notIn' in cond) return i[key] !== null && !cond.notIn.includes(i[key]);
      if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(i[key]);
      if (cond && typeof cond === 'object' && 'contains' in cond)
        return String(i[key] ?? '').toLowerCase().includes(String(cond.contains).toLowerCase());
      return i[key] === cond;
    });
  };

  const issueView = (i: Row) => ({ ...i, createdBy: safe(i.createdById), project: null });

  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? { ...u, memberships: db.members[u.id] ?? [], toolPermissions: [], complaintManager: null }
          : null;
      },
    },
    orgUnit: {
      findMany: async () => [
        { id: '34000000-0000-4000-8000-000000000001', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: '34000000-0000-4000-8000-000000000002', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
        { id: '34000000-0000-4000-8000-000000000003', type: 'SERVICE_LINE', departmentKind: null, parentId: '34000000-0000-4000-8000-000000000002', isActive: true },
        { id: '34000000-0000-4000-8000-000000000004', type: 'SERVICE_LINE', departmentKind: null, parentId: '34000000-0000-4000-8000-000000000002', isActive: true },
        { id: '34000000-0000-4000-8000-000000000005', type: 'TEAM', departmentKind: null, parentId: '34000000-0000-4000-8000-000000000003', isActive: true },
        { id: '34000000-0000-4000-8000-000000000006', type: 'TEAM', departmentKind: null, parentId: '34000000-0000-4000-8000-000000000004', isActive: true },
        { id: '34000000-0000-4000-8000-000000000007', type: 'TEAM', departmentKind: null, parentId: '34000000-0000-4000-8000-000000000001', isActive: true },
        { id: '34000000-0000-4000-8000-000000000008', type: 'TEAM', departmentKind: null, parentId: '34000000-0000-4000-8000-000000000001', isActive: true },
      ],
    },
    issueEntry: {
      findMany: async ({ where, orderBy, skip = 0, take = 200 }: Row) => {
        let rows = db.issues.filter((i) => matches(i, where));
        if (orderBy) {
          const [first] = orderBy as Row[];
          const [key, dir] = Object.entries(first)[0] as [string, string];
          rows = [...rows].sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (dir === 'desc' ? -1 : 1));
        }
        return rows.slice(skip, skip + take).map(issueView);
      },
      count: async ({ where }: Row) => db.issues.filter((i) => matches(i, where)).length,
    },
    savedView: {
      findMany: async ({ where }: Row) => db.views.filter((v) => v.ownerId === where.ownerId && v.page === where.page),
      count: async ({ where }: Row) => db.views.filter((v) => v.ownerId === where.ownerId && v.page === where.page).length,
      findUnique: async ({ where }: Row) => {
        if (where.id) return db.views.find((v) => v.id === where.id) ?? null;
        const k = where.ownerId_page_name;
        return db.views.find((v) => v.ownerId === k.ownerId && v.page === k.page && v.name === k.name) ?? null;
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), createdAt: new Date(), updatedAt: new Date(), ...data };
        db.views.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => Object.assign(db.views.find((v) => v.id === where.id)!, data),
      delete: async ({ where }: Row) => {
        db.views = db.views.filter((v) => v.id !== where.id);
      },
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const u = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1);
const VIEWER = u(2);
const SALES_PERSON = u(3);
const MGR_A = u(4);
const MGR_B = u(5);
const DEV_A1 = u(6);
const DEV_B1 = u(7);

const O = (n: string) => `34000000-0000-4000-8000-0000000000${n}`;
const SL_A = O('03');
const SL_B = O('04');
const TEAM_A1 = O('05');
const TEAM_B1 = O('06');
const SALES_TEAM_1 = O('07');
const SALES_TEAM_2 = O('08');
const PA = '35000000-0000-4000-8000-000000000001'; // project of team A1
const PB = '35000000-0000-4000-8000-000000000002'; // project of team B1

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER') => ({ id, systemRole, accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null });
const get = (as: string, url: string) => request(app).get(url).set('Authorization', auth(as));

const issue = (id: string, extra: Record<string, unknown>) => ({
  id,
  orderNumber: id,
  clientName: `client ${id}`,
  profileName: 'app_oreo',
  summary: `summary ${id}`,
  status: 'OPEN',
  riskLevel: 'LOW',
  projectId: null as string | null,
  teamId: null as string | null,
  serviceLineId: SL_A,
  valueCents: null as bigint | null,
  createdById: SALES_PERSON,
  createdAt: new Date(),
  ...extra,
});

const ids = (res: request.Response) => res.body.data.map((r: any) => r.id);

beforeEach(() => {
  invalidateOrgTree();
  db.views = [];
  db.projects = [
    // ADR 0025: PA is on a sales team 1 profile, PB on a sales team 2 profile.
    { id: PA, teamId: TEAM_A1, orders: [{ assigneeId: DEV_A1, assignees: [{ userId: DEV_A1 }] }], profile: { salesTeamId: SALES_TEAM_1 } },
    { id: PB, teamId: TEAM_B1, profile: { salesTeamId: SALES_TEAM_2 } },
  ];
  db.issues = [
    // Dhaka is UTC+6: 2026-12-10 in Dhaka runs from 2026-12-09T18:00Z to 2026-12-10T18:00Z.
    issue('I1', { projectId: PA, teamId: TEAM_A1, createdAt: new Date('2026-12-09T17:59:59Z') }),
    issue('I2', { projectId: PA, teamId: TEAM_A1, createdAt: new Date('2026-12-09T18:00:00Z') }),
    issue('I3', { projectId: PB, teamId: TEAM_B1, serviceLineId: SL_B, createdAt: new Date('2026-12-10T17:59:59Z') }),
    issue('I4', { projectId: PB, teamId: TEAM_B1, serviceLineId: SL_B, createdAt: new Date('2026-12-10T18:00:00Z') }),
  ];
  db.users = [person(ADMIN, 'SUPER_ADMIN'), person(VIEWER, 'VIEWER'), person(SALES_PERSON), person(MGR_A), person(MGR_B), person(DEV_A1), person(DEV_B1)];
  db.members = {
    [SALES_PERSON]: [{ unitId: SALES_TEAM_1, position: 'MEMBER' }],
    [MGR_A]: [{ unitId: SL_A, position: 'HEAD' }],
    [MGR_B]: [{ unitId: SL_B, position: 'HEAD' }],
    [DEV_A1]: [{ unitId: TEAM_A1, position: 'MEMBER' }],
    [DEV_B1]: [{ unitId: TEAM_B1, position: 'MEMBER' }],
  };
});

describe('issue list project and raised-date filters (T-350)', () => {
  const list = (as: string, qs: string) => get(as, `/api/v1/issues?sort=orderNumber&dir=asc&${qs}`);

  it('filters by project', async () => {
    expect(ids(await list(ADMIN, `projectId=${PA}`))).toEqual(['I1', 'I2']);
  });

  it('counts from and to as whole Dhaka days, both inclusive', async () => {
    expect(ids(await list(ADMIN, 'from=2026-12-10&to=2026-12-10'))).toEqual(['I2', 'I3']);
    expect(ids(await list(ADMIN, 'from=2026-12-10'))).toEqual(['I2', 'I3', 'I4']);
    expect(ids(await list(ADMIN, 'to=2026-12-10'))).toEqual(['I1', 'I2', 'I3']);
  });

  it('combines project and dates', async () => {
    expect(ids(await list(ADMIN, `projectId=${PB}&from=2026-12-10&to=2026-12-10`))).toEqual(['I3']);
  });

  it('ignores malformed dates', async () => {
    const res = await list(ADMIN, 'from=yesterday&to=2026-13-45');
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(['I1', 'I2', 'I3', 'I4']);
  });

  it('keeps access rules: a developer cannot reach another team project through the filter', async () => {
    expect(ids(await list(DEV_A1, `projectId=${PB}`))).toEqual([]);
    expect(ids(await list(DEV_A1, 'from=2026-12-10&to=2026-12-10'))).toEqual(['I2']);
  });
});
