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
const DEV_A2 = u(8);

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
    { id: PB, teamId: TEAM_B1, orders: [{ assigneeId: DEV_B1, assignees: [{ userId: DEV_B1 }] }], profile: { salesTeamId: SALES_TEAM_2 } },
  ];
  db.issues = [
    issue('I1', { projectId: PA, teamId: TEAM_A1, valueCents: 10000n, riskLevel: 'HIGH' }),
    issue('I2', { projectId: PA, teamId: TEAM_A1, valueCents: 10000n, status: 'WIP' }),
    issue('I3', { projectId: PB, teamId: TEAM_B1, serviceLineId: SL_B, valueCents: 30000n, status: 'RESOLVED' }),
    issue('I4', { serviceLineId: SL_A }), // no project, raised by SALES_PERSON
    issue('I5', { projectId: PB, teamId: TEAM_B1, serviceLineId: SL_B, valueCents: 30000n, summary: 'Wrong logo colours' }),
  ];
  db.users = [person(ADMIN, 'SUPER_ADMIN'), person(VIEWER, 'VIEWER'), person(SALES_PERSON), person(MGR_A), person(MGR_B), person(DEV_A1), person(DEV_B1), person(DEV_A2)];
  db.members = {
    [SALES_PERSON]: [{ unitId: SALES_TEAM_1, position: 'MEMBER' }],
    [MGR_A]: [{ unitId: SL_A, position: 'HEAD' }],
    [MGR_B]: [{ unitId: SL_B, position: 'HEAD' }],
    [DEV_A1]: [{ unitId: TEAM_A1, position: 'MEMBER' }],
    [DEV_B1]: [{ unitId: TEAM_B1, position: 'MEMBER' }],
    [DEV_A2]: [{ unitId: TEAM_A1, position: 'MEMBER' }],
  };
});

describe('issue list visibility (ISS-08)', () => {
  it.each([
    ['Super Admin', ADMIN, ['I1', 'I2', 'I3', 'I4', 'I5']],
    ['Viewer', VIEWER, ['I1', 'I2', 'I3', 'I4', 'I5']],
    // ADR 0025: Sales sees its own team's profile issues and the ones it raised; a Head position opens nothing else.
    // T-334: without a hold on the profile, a Sales member sees only the issue they raised.
    ['sales person of team 1 who raised I4', SALES_PERSON, ['I4']],
    ['Manager of service line A (also sees the unlinked issue of A)', MGR_A, ['I1', 'I2', 'I4']],
    ['Manager of service line B (not the unlinked issue of A)', MGR_B, ['I3', 'I5']],
    ['developer assigned to the project of team A1', DEV_A1, ['I1', 'I2']],
    ['developer assigned to the project of team B1 (open and resolved)', DEV_B1, ['I3', 'I5']],
    ['developer of team A1 with no assigned project (ADR 0102 §16)', DEV_A2, []],
  ])('%s sees %j', async (_n, who, expected) => {
    expect(ids(await get(who as string, '/api/v1/issues?sort=orderNumber&dir=asc')).sort()).toEqual(expected);
  });

  it('needs a login', async () => {
    expect((await request(app).get('/api/v1/issues')).status).toBe(401);
  });
});

describe('issue list filters, sort and paging (ISS-09)', () => {
  it('filters by status, risk, service line, team and project', async () => {
    expect(ids(await get(ADMIN, '/api/v1/issues?status=WIP'))).toEqual(['I2']);
    expect(ids(await get(ADMIN, '/api/v1/issues?riskLevel=HIGH'))).toEqual(['I1']);
    expect(ids(await get(ADMIN, `/api/v1/issues?serviceLineId=${SL_B}&sort=orderNumber&dir=asc`))).toEqual(['I3', 'I5']);
    expect(ids(await get(ADMIN, `/api/v1/issues?teamId=${TEAM_A1}&sort=orderNumber&dir=asc`))).toEqual(['I1', 'I2']);
    expect(ids(await get(ADMIN, `/api/v1/issues?projectId=${PB}&sort=orderNumber&dir=asc`))).toEqual(['I3', 'I5']);
  });

  it('searches the Order ID, client, profile and summary', async () => {
    expect(ids(await get(ADMIN, '/api/v1/issues?search=logo'))).toEqual(['I5']);
    expect(ids(await get(ADMIN, '/api/v1/issues?search=client i3'))).toEqual(['I3']);
  });

  it('sorts both ways and pages', async () => {
    expect(ids(await get(ADMIN, '/api/v1/issues?sort=orderNumber&dir=desc'))).toEqual(['I5', 'I4', 'I3', 'I2', 'I1']);
    const page = await get(ADMIN, '/api/v1/issues?sort=orderNumber&dir=asc&limit=2&page=2');
    expect(ids(page)).toEqual(['I3', 'I4']);
    expect(page.body.meta).toMatchObject({ page: 2, limit: 2, total: 5, totalPage: 3 });
  });

  it('allows up to 1,000 rows in a page and refuses more or an unknown sort column', async () => {
    expect((await get(ADMIN, '/api/v1/issues?limit=1000')).status).toBe(200);
    expect((await get(ADMIN, '/api/v1/issues?limit=1001')).status).toBe(400);
    expect((await get(ADMIN, '/api/v1/issues?sort=notAColumn')).status).toBe(400);
    expect((await get(ADMIN, '/api/v1/issues?status=DONE')).status).toBe(400);
  });
});

describe('issue summary bar (ISS-08)', () => {
  it('counts all and active issues and counts a project value once', async () => {
    const res = await get(ADMIN, '/api/v1/issues/summary');
    // Active: I1, I2 (same project, 100.00 once), I4 (no value), I5 (300.00).
    expect(res.body.data).toEqual({ total: 5, active: 4, valueAtRiskCents: '40000' });
  });

  it('counts only what the person may see', async () => {
    expect((await get(DEV_A1, '/api/v1/issues/summary')).body.data).toEqual({ total: 2, active: 2, valueAtRiskCents: '10000' });
    expect((await get(DEV_B1, '/api/v1/issues/summary')).body.data).toEqual({ total: 2, active: 1, valueAtRiskCents: '30000' });
  });

  it('follows the filters but ignores the status filter, so the bar still shows the whole picture', async () => {
    const res = await get(ADMIN, `/api/v1/issues/summary?serviceLineId=${SL_B}&status=RESOLVED`);
    expect(res.body.data).toEqual({ total: 2, active: 1, valueAtRiskCents: '30000' });
  });
});

describe('saved views (ISS-09)', () => {
  const post = (as: string, body: object) => request(app).post('/api/v1/saved-views').set('Authorization', auth(as)).send(body);
  const definition = { filters: { status: 'OPEN' }, sort: { column: 'deadlineAt', dir: 'asc' }, widths: { summary: 320 } };

  it('keeps views per person and per page', async () => {
    expect((await post(DEV_A1, { page: 'issues', name: 'My open ones', definition })).status).toBe(201);
    expect((await post(DEV_A1, { page: 'projects', name: 'My open ones', definition })).status).toBe(201);
    expect((await get(DEV_A1, '/api/v1/saved-views?page=issues')).body.data).toHaveLength(1);
    expect((await get(DEV_A1, '/api/v1/saved-views?page=projects')).body.data).toHaveLength(1);
    expect((await get(DEV_B1, '/api/v1/saved-views?page=issues')).body.data).toHaveLength(0);
  });

  it('refuses a repeated name for the same person and page', async () => {
    await post(DEV_A1, { page: 'issues', name: 'Mine', definition });
    expect((await post(DEV_A1, { page: 'issues', name: 'Mine', definition })).status).toBe(409);
    expect((await post(DEV_B1, { page: 'issues', name: 'Mine', definition })).status).toBe(201);
  });

  it('hides other people\'s views: they cannot be read, changed or removed', async () => {
    const id = (await post(DEV_A1, { page: 'issues', name: 'Mine', definition })).body.data.id;
    const patch = request(app).patch(`/api/v1/saved-views/${id}`).set('Authorization', auth(DEV_B1)).send({ name: 'Stolen' });
    expect((await patch).status).toBe(404);
    expect((await request(app).delete(`/api/v1/saved-views/${id}`).set('Authorization', auth(DEV_B1))).status).toBe(404);
    expect(db.views).toHaveLength(1);
    expect(db.views[0].name).toBe('Mine');
  });

  it('renames, changes the definition and deletes your own view', async () => {
    const id = (await post(DEV_A1, { page: 'issues', name: 'Mine', definition })).body.data.id;
    const patch = (body: object) => request(app).patch(`/api/v1/saved-views/${id}`).set('Authorization', auth(DEV_A1)).send(body);
    expect((await patch({ name: 'Renamed' })).body.data.name).toBe('Renamed');
    expect((await patch({ definition: { filters: {} } })).status).toBe(200);
    expect((await patch({})).status).toBe(400);
    expect((await request(app).delete(`/api/v1/saved-views/${id}`).set('Authorization', auth(DEV_A1))).status).toBe(200);
    expect(db.views).toHaveLength(0);
  });

  it('refuses renaming onto another of your views', async () => {
    await post(DEV_A1, { page: 'issues', name: 'One', definition });
    const id = (await post(DEV_A1, { page: 'issues', name: 'Two', definition })).body.data.id;
    const res = await request(app).patch(`/api/v1/saved-views/${id}`).set('Authorization', auth(DEV_A1)).send({ name: 'One' });
    expect(res.status).toBe(409);
  });

  it('rejects an unknown page, an empty name and a view that is too large', async () => {
    expect((await post(DEV_A1, { page: 'chat', name: 'x', definition })).status).toBe(400);
    expect((await post(DEV_A1, { page: 'issues', name: ' ', definition })).status).toBe(400);
    expect((await post(DEV_A1, { page: 'issues', name: 'big', definition: { blob: 'x'.repeat(11_000) } })).status).toBe(400);
    expect(db.views).toHaveLength(0);
  });

  it('needs a login', async () => {
    expect((await request(app).get('/api/v1/saved-views?page=issues')).status).toBe(401);
  });
});
