import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, broadcast } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    projects: [] as Row[],
    assignees: [] as Row[],
    audits: [] as Row[],
    notes: [] as Row[],
  };
  let seq = 0;
  const id = () => `94000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const broadcast = vi.fn(async () => undefined);

  const safeUser = (userId: string) => ({
    id: userId,
    employeeId: `E-${userId.slice(-3)}`,
    fullName: `User ${userId.slice(-3)}`,
    designation: null,
    memberships: [],
  });

  // Evaluates the part of a Prisma "where" the project service builds.
  const matches = (p: Row, where: Row | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]: [string, any]) => {
      if (key === 'AND') return (cond as Row[]).every((c) => matches(p, c));
      if (key === 'OR') return (cond as Row[]).some((c) => matches(p, c));
      if (key === 'source') return true;
      if (key === 'profile') return cond.salesTeamId.in.includes(p.profile?.salesTeamId);
      if (key === 'assignees') return p.assignees.some((a: Row) => a.userId === cond.some.userId);
      if (key === 'notInSheetAt') return cond === null ? p.notInSheetAt === null : true;
      if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(p[key]);
      if (cond && typeof cond === 'object' && 'contains' in cond)
        return String(p[key]).toLowerCase().includes(String(cond.contains).toLowerCase());
      return p[key] === cond;
    });
  };

  const shape = (p: Row, select: Row) => {
    if (!select.assignees?.select?.user) return { ...p, assignees: p.assignees.map((a: Row) => ({ userId: a.userId })) };
    return {
      ...p,
      team: { id: p.teamId, name: p.teamId },
      serviceLine: { id: p.serviceLineId, name: p.serviceLineId },
      salesPerson: safeUser(p.salesPersonId),
      assignees: p.assignees.map((a: Row) => ({ user: safeUser(a.userId) })),
      _count: { issues: p.openIssues ?? 0 },
    };
  };

  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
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
        { id: '31000000-0000-4000-8000-0000000000b1', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b2', type: 'TEAM', departmentKind: null, parentId: '31000000-0000-4000-8000-0000000000b1', isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b3', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b4', type: 'SERVICE_LINE', departmentKind: null, parentId: '31000000-0000-4000-8000-0000000000b3', isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b5', type: 'SERVICE_LINE', departmentKind: null, parentId: '31000000-0000-4000-8000-0000000000b3', isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b6', type: 'TEAM', departmentKind: null, parentId: '31000000-0000-4000-8000-0000000000b4', isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b7', type: 'TEAM', departmentKind: null, parentId: '31000000-0000-4000-8000-0000000000b4', isActive: true },
        { id: '31000000-0000-4000-8000-0000000000b8', type: 'TEAM', departmentKind: null, parentId: '31000000-0000-4000-8000-0000000000b5', isActive: true },
      ],
    },
    project: {
      findMany: async ({ where, select, skip = 0, take = 20 }: Row) =>
        db.projects.filter((p) => matches(p, where)).slice(skip, skip + take).map((p) => shape(p, select)),
      count: async ({ where }: Row) => db.projects.filter((p) => matches(p, where)).length,
      groupBy: async ({ where }: Row) => {
        const counts: Record<string, number> = {};
        db.projects.filter((p) => matches(p, where)).forEach((p) => (counts[p.status] = (counts[p.status] ?? 0) + 1));
        return Object.entries(counts).map(([status, n]) => ({ status, _count: { _all: n } }));
      },
      findUnique: async ({ where, select }: Row) => {
        const p = db.projects.find((x) => x.id === where.id);
        return p ? shape(p, select) : null;
      },
    },
    projectAssignee: {
      findUnique: async ({ where }: Row) =>
        db.assignees.find(
          (a) => a.projectId === where.projectId_userId?.projectId && a.userId === where.projectId_userId?.userId,
        ) ?? null,
      create: async ({ data }: Row) => {
        const row = { id: id(), ...data };
        db.assignees.push(row);
        db.projects.find((p) => p.id === data.projectId)!.assignees.push({ userId: data.userId });
        return { id: row.id };
      },
      delete: async ({ where }: Row) => {
        const a = db.assignees.find((x) => x.id === where.id)!;
        db.assignees = db.assignees.filter((x) => x.id !== where.id);
        const p = db.projects.find((x) => x.id === a.projectId)!;
        p.assignees = p.assignees.filter((x: Row) => x.userId !== a.userId);
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
    notification: {
      createManyAndReturn: async ({ data }: Row) => {
        db.notes.push(...data);
        return data.map((d: Row, i: number) => ({ id: BigInt(i + 1), ...d, createdAt: new Date() }));
      },
    },
  };
  return { db, fake, broadcast };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/realtime', () => ({ broadcast }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const u = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1);
const VIEWER = u(2);
const SALES_LEAD = u(3);
const SALES_TL = u(4);
const SALES_MEMBER = u(5);
const OPS_HEAD = u(6);
const MGR_A = u(7);
const MGR_B = u(8);
const TL_A1 = u(9);
const TL_A2 = u(10);
const CO_A1 = u(11);
const DEV_A1 = u(12);
const DEV_A1_SPARE = u(13);
const DEV_B1 = u(14);
const OUTSIDER = u(15);

const P1 = '30000000-0000-4000-8000-000000000001'; // team-a1
const P2 = '30000000-0000-4000-8000-000000000002'; // team-a2
const P3 = '30000000-0000-4000-8000-000000000003'; // team-b1
const SALES_TEAM = '31000000-0000-4000-8000-0000000000b2';

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER') => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const project = (id: string, teamId: string, serviceLineId: string, status: string, extra = {}) => ({
  id,
  orderNumber: `ORD-${id.slice(-1)}`,
  orderDate: new Date('2026-11-01'),
  profileName: 'app_oreo',
  clientUserId: 'client_1',
  orderLink: null,
  instructionUrl: null,
  category: null,
  status,
  valueCents: 5000n,
  deadlineAt: null,
  lastSyncedAt: new Date(),
  notInSheetAt: null,
  teamId,
  serviceLineId,
  salesPersonId: SALES_MEMBER,
  // ADR 0025: P1 and P2 are on the sales team's profile; P3's profile has no sales team yet.
  profile: { salesTeamId: id === P3 ? null : SALES_TEAM } as { salesTeamId: string | null } | null,
  assignees: [] as { userId: string }[],
  ...extra,
});

const list = (as: string, qs = '') => request(app).get(`/api/v1/projects${qs}`).set('Authorization', auth(as));
const assign = (as: string, projectId: string, userId: string) =>
  request(app).put(`/api/v1/projects/${projectId}/assignees/${userId}`).set('Authorization', auth(as));
const unassign = (as: string, projectId: string, userId: string) =>
  request(app).delete(`/api/v1/projects/${projectId}/assignees/${userId}`).set('Authorization', auth(as));

beforeEach(() => {
  invalidateOrgTree();
  broadcast.mockClear();
  db.audits = [];
  db.notes = [];
  db.assignees = [];
  db.projects = [
    project(P1, '31000000-0000-4000-8000-0000000000b6', '31000000-0000-4000-8000-0000000000b4', 'WIP', { openIssues: 2 }),
    project(P2, '31000000-0000-4000-8000-0000000000b7', '31000000-0000-4000-8000-0000000000b4', 'DELIVERED'),
    project(P3, '31000000-0000-4000-8000-0000000000b8', '31000000-0000-4000-8000-0000000000b5', 'WIP'),
  ];
  db.users = [
    person(ADMIN, 'SUPER_ADMIN'),
    person(VIEWER, 'VIEWER'),
    ...[SALES_LEAD, SALES_TL, SALES_MEMBER, OPS_HEAD, MGR_A, MGR_B, TL_A1, TL_A2, CO_A1, DEV_A1, DEV_A1_SPARE, DEV_B1, OUTSIDER].map(
      (id) => person(id),
    ),
  ];
  db.members = {
    [SALES_LEAD]: [{ unitId: '31000000-0000-4000-8000-0000000000b1', position: 'HEAD' }],
    [SALES_TL]: [{ unitId: '31000000-0000-4000-8000-0000000000b2', position: 'HEAD' }],
    [SALES_MEMBER]: [{ unitId: '31000000-0000-4000-8000-0000000000b2', position: 'MEMBER' }],
    [OPS_HEAD]: [{ unitId: '31000000-0000-4000-8000-0000000000b3', position: 'HEAD' }],
    [MGR_A]: [{ unitId: '31000000-0000-4000-8000-0000000000b4', position: 'HEAD' }],
    [MGR_B]: [{ unitId: '31000000-0000-4000-8000-0000000000b5', position: 'HEAD' }],
    [TL_A1]: [{ unitId: '31000000-0000-4000-8000-0000000000b6', position: 'HEAD' }],
    [TL_A2]: [{ unitId: '31000000-0000-4000-8000-0000000000b7', position: 'HEAD' }],
    [CO_A1]: [{ unitId: '31000000-0000-4000-8000-0000000000b6', position: 'DEPUTY' }],
    [DEV_A1]: [{ unitId: '31000000-0000-4000-8000-0000000000b6', position: 'MEMBER' }],
    [DEV_A1_SPARE]: [{ unitId: '31000000-0000-4000-8000-0000000000b6', position: 'MEMBER' }],
    [DEV_B1]: [{ unitId: '31000000-0000-4000-8000-0000000000b8', position: 'MEMBER' }],
  };
});

const ids = (res: request.Response) => res.body.data.map((r: any) => r.id).sort();

describe('who sees which projects (KAM-23)', () => {
  it.each([
    ['Super Admin', ADMIN],
    ['Viewer', VIEWER],
    ['Sales Lead', SALES_LEAD],
    ['Ops Head', OPS_HEAD],
  ])('%s sees every project', async (_name, who) => {
    expect(ids(await list(who))).toEqual([P1, P2, P3]);
  });

  it.each([
    // ADR 0025: Sales sees the projects on its own team's profiles, never one whose profile has no team.
    ['sales Team Lead', SALES_TL, [P1, P2]],
    ['sales member', SALES_MEMBER, [P1, P2]],
    // ADR 0025: a Head position no longer opens another line's or team's projects.
    ['Manager of another service line', MGR_B, [P3]],
    ['Team Leader of another team', TL_A2, [P2]],
    ['developer', DEV_A1, [P1]],
    ['Co-leader (U-21: own team only)', CO_A1, [P1]],
    ['developer of another service line', DEV_B1, [P3]],
    ['person with no team', OUTSIDER, []],
  ])('%s sees only %j', async (_name, who, expected) => {
    expect(ids(await list(who as string))).toEqual(expected);
  });

  it('answers 404 for a project the person cannot see, the same as for one that does not exist', async () => {
    const hidden = await request(app).get(`/api/v1/projects/${P3}`).set('Authorization', auth(DEV_A1));
    const missing = await request(app)
      .get('/api/v1/projects/30000000-0000-4000-8000-0000000000ff')
      .set('Authorization', auth(DEV_A1));
    expect(hidden.status).toBe(404);
    expect(hidden.body.message).toBe(missing.body.message);
    expect((await request(app).get(`/api/v1/projects/${P1}`).set('Authorization', auth(DEV_A1))).status).toBe(200);
  });

  it('needs a login', async () => {
    expect((await request(app).get('/api/v1/projects')).status).toBe(401);
  });

  it('every Operation manager also sees projects with no Operation team (blank Delivered By); others do not', async () => {
    const P4 = '30000000-0000-4000-8000-0000000000e4';
    db.projects.push({ ...project(P4, '31000000-0000-4000-8000-0000000000b6', '31000000-0000-4000-8000-0000000000b4', 'WIP'), teamId: null, serviceLineId: null });
    for (const mgr of [MGR_A, MGR_B]) {
      expect(ids(await list(mgr))).toContain(P4);
      expect((await request(app).get(`/api/v1/projects/${P4}`).set('Authorization', auth(mgr))).status).toBe(200);
    }
    for (const who of [DEV_A1, TL_A1, OUTSIDER]) expect(ids(await list(who))).not.toContain(P4);
    expect((await request(app).get(`/api/v1/projects/${P4}`).set('Authorization', auth(DEV_A1))).status).toBe(404);
  });
});

describe('listing', () => {
  it('shows the open issue count, the assignees and which ones are mine', async () => {
    db.projects[0].assignees.push({ userId: DEV_A1 });
    const mine = (await list(DEV_A1)).body.data[0];
    expect(mine.openIssues).toBe(2);
    expect(mine.assignedToMe).toBe(true);
    expect(mine.assignees).toHaveLength(1);
    expect(mine.salesPerson.id).toBe(SALES_MEMBER);
    expect((await list(TL_A1)).body.data.find((p: any) => p.id === P1).assignedToMe).toBe(false);
  });

  it('filters by status, team, search and My Projects, and groups counts under the same visibility', async () => {
    expect(ids(await list(ADMIN, '?status=WIP'))).toEqual([P1, P3]);
    expect(ids(await list(ADMIN, '?teamId=31000000-0000-4000-8000-0000000000b7'))).toEqual([P2]);
    expect(ids(await list(ADMIN, '?search=ord-3'))).toEqual([P3]);
    db.projects[1].assignees.push({ userId: TL_A2 });
    expect(ids(await list(TL_A2, '?mine=true'))).toEqual([P2]);
    const counts = (await request(app).get('/api/v1/projects/counts').set('Authorization', auth(DEV_A1))).body.data;
    expect(counts).toEqual({ NRA: 0, WIP: 1, DELIVERED: 0, REVISION: 0, ISSUES: 0, CANCELLED: 0, MAINTENANCE: 0 });
  });

  it('hides projects the sheet dropped unless asked', async () => {
    db.projects[2].notInSheetAt = new Date();
    expect(ids(await list(ADMIN))).toEqual([P1, P2]);
    expect(ids(await list(ADMIN, '?includeGone=true'))).toEqual([P1, P2, P3]);
  });

  it('ADR 0088: filters projects with no amount', async () => {
    db.projects.forEach((p: any, i: number) => (p.totalValueCents = i === 1 ? null : BigInt(1000)));
    expect(ids(await list(ADMIN, '?missingAmount=true'))).toEqual([P2]);
    expect(ids(await list(ADMIN, '?missingAmount=false'))).toEqual([P1, P2, P3]);
  });

  it('rejects an unknown status', async () => {
    expect((await list(ADMIN, '?status=DONE')).status).toBe(400);
  });
});

describe('assigning members (KAM-21)', () => {
  it.each([
    ['Super Admin', ADMIN],
    ['Ops Head', OPS_HEAD],
    ['Manager of the service line', MGR_A],
    ['Team Leader of the team', TL_A1],
    ['Co-leader of the team', CO_A1],
  ])('%s can assign a team member', async (_name, who) => {
    const res = await assign(who, P1, DEV_A1_SPARE);
    expect(res.status).toBe(200);
    expect(res.body.data.assigned).toBe(true);
  });

  it.each([
    ['Manager of another service line', MGR_B],
    ['Team Leader of another team', TL_A2],
  ])('%s cannot see the project, so gets 404', async (_name, who) => {
    expect((await assign(who, P1, DEV_A1_SPARE)).status).toBe(404);
    expect(db.assignees).toHaveLength(0);
  });

  it.each([
    ['Sales Lead', SALES_LEAD],
    ['sales Team Lead', SALES_TL],
    ['sales member', SALES_MEMBER],
    ['developer', DEV_A1],
    ['Viewer', VIEWER],
  ])('%s cannot assign (403)', async (_name, who) => {
    expect((await assign(who, P1, DEV_A1_SPARE)).status).toBe(403);
    expect(db.assignees).toHaveLength(0);
  });

  it('answers 404 to someone who cannot see the project', async () => {
    expect((await assign(OUTSIDER, P1, DEV_A1_SPARE)).status).toBe(404);
  });

  it('refuses a person who is not a member of the team, and an unknown person', async () => {
    expect((await assign(TL_A1, P1, DEV_B1)).status).toBe(403);
    expect((await assign(TL_A1, P1, u(99))).status).toBe(404);
    expect(db.assignees).toHaveLength(0);
  });

  it('notifies the assignee once, audits, and treats a repeat as already assigned', async () => {
    await assign(TL_A1, P1, DEV_A1_SPARE);
    expect(db.notes).toHaveLength(1);
    expect(db.notes[0]).toMatchObject({ recipientId: DEV_A1_SPARE, type: 'PROJECT_ASSIGNED' });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(db.audits).toMatchObject([{ entity: 'PROJECT_ASSIGNEE', action: 'CREATE', actorId: TL_A1 }]);

    const again = await assign(TL_A1, P1, DEV_A1_SPARE);
    expect(again.body.data.assigned).toBe(false);
    expect(db.assignees).toHaveLength(1);
    expect(db.notes).toHaveLength(1);
  });

  it('shows the project in My Projects for the new assignee', async () => {
    await assign(TL_A1, P1, DEV_A1_SPARE);
    expect(ids(await list(DEV_A1_SPARE, '?mine=true'))).toEqual([P1]);
  });

  it('unassigns with the same rule, audits, and 404s when nobody is assigned', async () => {
    await assign(TL_A1, P1, DEV_A1_SPARE);
    expect((await unassign(DEV_A1, P1, DEV_A1_SPARE)).status).toBe(403);
    expect((await unassign(TL_A2, P1, DEV_A1_SPARE)).status).toBe(404);
    expect((await unassign(TL_A1, P1, DEV_A1_SPARE)).status).toBe(200);
    expect(db.assignees).toHaveLength(0);
    expect(db.audits.map((a) => a.action)).toEqual(['CREATE', 'DELETE']);
    expect((await unassign(TL_A1, P1, DEV_A1_SPARE)).status).toBe(404);
  });

  it('offers no way to edit sheet fields', async () => {
    const res = await request(app)
      .patch(`/api/v1/projects/${P1}`)
      .set('Authorization', auth(ADMIN))
      .send({ status: 'CANCELLED' });
    expect(res.status).toBe(404);
    expect(db.projects[0].status).toBe('WIP');
  });
});
