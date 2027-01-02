import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, notify, lines } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose rows for the in-memory fake
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    grants: {} as Record<string, string[]>,
    projects: [] as Row[],
    issues: [] as Row[],
    activities: [] as Row[],
    audits: [] as Row[],
    sent: [] as Row[],
    // T-281: who holds the project's profile now (null: nobody).
    holder: null as string | null,
  };
  let seq = 0;
  const id = () => `95000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const notify = vi.fn(async (_tx: unknown, to: string[], type: string, payload: Row) => {
    db.sent.push({ to: [...to].sort(), type, payload });
    return { publish: async () => undefined };
  });
  const safe = (userId: string) => ({
    id: userId,
    employeeId: `E-${userId.slice(-3)}`,
    fullName: `User ${userId.slice(-3)}`,
    designation: null,
    memberships: [],
  });
  // Lines posted in the project group (CHAT-14), captured from the system message helper.
  const lines = [] as Row[];
  const issueView = (i: Row) => ({
    ...i,
    createdBy: safe(i.createdById),
    statusChangedBy: i.statusChangedById ? safe(i.statusChangedById) : null,
    project: i.projectId
      ? (() => {
          const p = db.projects.find((x) => x.id === i.projectId)!;
          // T-334: a Sales member sees the project while holding its profile.
          return { teamId: p.teamId, salesPersonId: p.salesPersonId, profile: p.profile ? { ...p.profile, holds: db.holder ? [{ userId: db.holder }] : [] } : p.profile, assignees: p.assignees, orders: (p.orders ?? []).map((o: Row) => ({ assignees: [{ userId: o.assigneeId }] })), extraTeams: p.extraTeams ?? [], currentOrder: p.assignees?.[0] ? { assigneeId: p.assignees[0].userId, assignees: [{ userId: p.assignees[0].userId }] } : null };
        })()
      : null,
  });
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    // ADR 0043: nobody has muted the project here.
    projectMute: { findMany: async () => [] },
    // ADR 0142: no project here has an extra Operation team.
    projectExtraTeam: { findMany: async () => [] },
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? {
              ...u,
              memberships: db.members[u.id] ?? [],
              toolPermissions: (db.grants[u.id] ?? []).map((permission) => ({ permission })),
              complaintManager: null,
            }
          : null;
      },
      findUniqueOrThrow: async ({ where }: Row) => ({ fullName: `User ${String(where.id).slice(-3)}` }),
      findMany: async ({ where }: Row) =>
        db.users
          .filter((x) => (where.id.in as string[]).includes(x.id))
          // ADR 0056: the Super Admin filter in withoutSuperAdmins.
          .filter((x) => !where.systemRole || (x as Row).systemRole === where.systemRole)
          .map((x) => ({ ...x, memberships: db.members[x.id] ?? [] })),
    },
    conversation: {
      findFirst: async ({ where }: Row) => ({ id: `group-${where.projectId}` }),
    },
    orgUnit: {
      findMany: async () => [
        { id: '32000000-0000-4000-8000-000000000001', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: '32000000-0000-4000-8000-000000000002', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
        { id: '32000000-0000-4000-8000-000000000003', type: 'SERVICE_LINE', departmentKind: null, parentId: '32000000-0000-4000-8000-000000000002', isActive: true },
        { id: '32000000-0000-4000-8000-000000000004', type: 'SERVICE_LINE', departmentKind: null, parentId: '32000000-0000-4000-8000-000000000002', isActive: true },
        { id: '32000000-0000-4000-8000-000000000005', type: 'TEAM', departmentKind: null, parentId: '32000000-0000-4000-8000-000000000003', isActive: true },
        { id: '32000000-0000-4000-8000-000000000006', type: 'TEAM', departmentKind: null, parentId: '32000000-0000-4000-8000-000000000004', isActive: true },
        { id: '32000000-0000-4000-8000-000000000007', type: 'TEAM', departmentKind: null, parentId: '32000000-0000-4000-8000-000000000001', isActive: true },
        { id: '32000000-0000-4000-8000-000000000008', type: 'DEPARTMENT', departmentKind: 'BDT', parentId: null, isActive: true },
        { id: '32000000-0000-4000-8000-000000000009', type: 'TEAM', departmentKind: null, parentId: '32000000-0000-4000-8000-000000000001', isActive: true },
      ],
    },
    project: {
      findUnique: async ({ where }: Row) => {
        const p = db.projects.find((x) => (where.id ? x.id === where.id : x.orderNumber === where.orderNumber));
        // T-294: the current order's assignee (the first assignee in the fixture).
        return p
          ? { ...p, profile: p.profile ? { ...p.profile, holds: db.holder ? [{ userId: db.holder }] : [] } : p.profile, name: p.orderNumber, team: null, currentOrderId: p.assignees?.[0] ? `order-${p.id}` : null, serviceLine: { name: `Line ${p.serviceLineId}` }, orders: (p.orders ?? []).map((o: Row) => ({ assignees: [{ userId: o.assigneeId }] })), currentOrder: p.assignees?.[0] ? { assigneeId: p.assignees[0].userId, assignees: [{ userId: p.assignees[0].userId }] } : null }
          : null;
      },
      // ADR 0102 §16: "is this project assigned to the member?", asked only for plain Operation members.
      count: async ({ where }: Row) => {
        const asked = JSON.stringify(where);
        return db.projects.filter((p) => p.id === where.AND[0].id && (p.assignees ?? []).some((a: Row) => (asked.includes(`"assigneeId":"${a.userId}"`) || asked.includes(`"userId":"${a.userId}"`)))).length;
      },
      // ADR 0033: a status change bumps the project's My Work activity time.
      update: async () => ({}),
    },
    workEvent: { create: async ({ data }: Row) => data },
    // T-294: Operation notices reach the current order's assignee and the helpers only (plain members get nothing).
    order: {
      findMany: async ({ where }: Row) =>
        db.projects
          .filter((p) => p.id === where.projectId)
          .flatMap((p) => (p.assignees ?? []).slice(0, 1).map((a: Row) => ({ id: `order-${p.id}`, assigneeId: a.userId, assignedAt: new Date() }))),
    },
    // ADR 0155: an order's members; the fixture's order has its first assignee as the only member.
    orderAssignee: {
      findMany: async ({ where }: Row) => {
        const ids: string[] = where.orderId?.in ?? (where.orderId ? [where.orderId] : []);
        return db.projects
          .filter((p) => (where.order?.projectId ? p.id === where.order.projectId : ids.includes(`order-${p.id}`)))
          .flatMap((p) => (p.assignees ?? []).slice(0, 1).map((a: Row) => ({ orderId: `order-${p.id}`, userId: a.userId, assignedAt: new Date(), user: { fullName: `User ${String(a.userId).slice(-3)}` } })));
      },
    },
    projectHelper: { findMany: async () => [] },
    // T-297: no Lead is away in these tests, so no backup stands in for the Lead.
    leadBackup: { findMany: async () => [] },
    // T-281: the current holder of the profile and the Leads' sound switch (all off here).
    profileHold: { findFirst: async () => (db.holder ? { userId: db.holder } : null) },
    appSetting: { findMany: async () => [] },
    membership: {
      findMany: async ({ where }: Row) => {
        // T-294: the Operation team check (opsLinks) asks for one team's members by id, with no OR.
        if (!where.OR) {
          return Object.entries(db.members).flatMap(([userId, list]) =>
            list
              .filter((m) => where.unitId === m.unitId && (!where.userId?.in || (where.userId.in as string[]).includes(userId)))
              .map((m) => ({ userId, unitId: m.unitId, position: m.position })),
          );
        }
        const out: Row[] = [];
        for (const [userId, list] of Object.entries(db.members)) {
          for (const m of list) {
            const hit = (where.OR as Row[]).some(
              (c) =>
                (typeof c.unitId === 'string' ? c.unitId === m.unitId : (c.unitId.in as string[]).includes(m.unitId)) &&
                (c.position === undefined || (typeof c.position === 'string' ? c.position === m.position : c.position.in.includes(m.position))),
            );
            if (hit) out.push({ userId, unitId: m.unitId, position: m.position });
          }
        }
        return out;
      },
    },
    issueEntry: {
      create: async ({ data }: Row) => {
        const row = {
          id: id(),
          version: 0,
          status: 'OPEN',
          statusChangedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        db.issues.push(row);
        return issueView(row);
      },
      findUnique: async ({ where }: Row) => {
        const i = db.issues.find((x) => x.id === where.id);
        return i ? issueView(i) : null;
      },
      updateMany: async ({ where, data }: Row) => {
        const i = db.issues.find((x) => x.id === where.id && x.version === where.version);
        if (!i) return { count: 0 };
        for (const [k, v] of Object.entries(data)) {
          if (k === 'version') i.version += (v as Row).increment;
          else i[k] = v;
        }
        return { count: 1 };
      },
    },
    issueActivity: {
      create: async ({ data }: Row) => {
        const row = { id: BigInt(db.activities.length + 1), createdAt: new Date(), ...data };
        db.activities.push(row);
        return row;
      },
      findMany: async ({ where }: Row) =>
        db.activities
          .filter((a) => a.issueId === where.issueId)
          .map((a) => ({ ...a, actor: safe(a.actorId) })),
    },
    issueAttachment: { createMany: async ({ data }: Row) => ({ count: (data as unknown[]).length }) },
    // ADR 0096: Operation notices also go to people who kept the thread after a team change.
    projectFollower: { findMany: async () => [] },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
  };
  return { db, fake, notify, lines };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/modules/Notification/notification.service', () => ({ notify }));
vi.mock('../../src/modules/Conversation/projectGroup', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncProjectGroup: async () => null,
}));
vi.mock('../../src/modules/Message/systemMessage', () => ({
  postSystemMessage: async (m: Record<string, unknown>) => {
    lines.push(m);
  },
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const u = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SALES_LEAD = u(1);
const SALES_PERSON = u(2);
const MGR_A = u(3);
const TL_A1 = u(4);
const CO_A1 = u(5);
const DEV_ASSIGNED = u(6);
const DEV_OTHER = u(7);
const DEV_B1 = u(8);
const VIEWER = u(9);
const ADMIN = u(10);
const OUTSIDER = u(11);
const SALES_MATE = u(12); // another member of the project's sales team, not holding the profile (T-334: sees nothing)
const SALES_OTHER = u(13); // a member of a different sales team
const BDT_HEAD = u(14); // Head of another department
const SALES_MGR = u(15); // ADR 0046: a Manager of the Sales department above the project's Sales team
const OPS_MGR = u(16); // ADR 0046: a Manager of the Operation department above the project's Operation team

const T = (n: string) => `32000000-0000-4000-8000-0000000000${n}`;
const SALES_DEPT = T('01');
const SL_A = T('03');
const SL_B = T('04');
const TEAM_A1 = T('05');
const TEAM_B1 = T('06');
const SALES_TEAM = T('07');
const BDT_DEPT = T('08');
const SALES_TEAM_2 = T('09');
const PROJECT = '33000000-0000-4000-8000-000000000001';

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER') => ({ id, systemRole, accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null });
const api = (as: string) => ({
  get: (url: string) => request(app).get(`/api/v1/issues${url}`).set('Authorization', auth(as)),
  post: (url: string, body: object = {}) => request(app).post(`/api/v1/issues${url}`).set('Authorization', auth(as)).send(body),
  patch: (url: string, body: object) => request(app).patch(`/api/v1/issues${url}`).set('Authorization', auth(as)).send(body),
});

const raise = { orderNumber: 'ORD-1', summary: 'Client says the logo is wrong' };

beforeEach(() => {
  invalidateOrgTree();
  notify.mockClear();
  db.issues = [];
  db.activities = [];
  db.audits = [];
  db.sent = [];
  db.holder = SALES_PERSON;
  lines.length = 0;
  db.projects = [
    {
      id: PROJECT,
      orderNumber: 'ORD-1',
      profileName: 'app_oreo',
      clientUserId: 'client_1',
      category: 'Logo',
      instructionUrl: 'https://docs.example.test/i',
      valueCents: 12000n,
      deadlineAt: new Date('2026-12-01T10:00:00Z'),
      teamId: TEAM_A1,
      serviceLineId: SL_A,
      salesPersonId: SALES_PERSON,
      profileId: '34000000-0000-4000-8000-000000000001',
      profile: { salesTeamId: SALES_TEAM }, // ADR 0025: the profile belongs to the sales person's team
      assignees: [{ userId: DEV_ASSIGNED }],
      orders: [],
    },
  ];
  db.users = [
    SALES_LEAD, SALES_PERSON, MGR_A, TL_A1, CO_A1, DEV_ASSIGNED, DEV_OTHER, DEV_B1, OUTSIDER, SALES_MATE, SALES_OTHER, BDT_HEAD, SALES_MGR, OPS_MGR,
  ].map((id) => person(id)).concat([person(VIEWER, 'VIEWER'), person(ADMIN, 'SUPER_ADMIN')]);
  db.members = {
    [SALES_LEAD]: [{ unitId: SALES_DEPT, position: 'HEAD' }],
    [SALES_PERSON]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
    [MGR_A]: [{ unitId: SL_A, position: 'HEAD' }],
    [TL_A1]: [{ unitId: TEAM_A1, position: 'HEAD' }],
    [CO_A1]: [{ unitId: TEAM_A1, position: 'DEPUTY' }],
    [DEV_ASSIGNED]: [{ unitId: TEAM_A1, position: 'MEMBER' }],
    [DEV_OTHER]: [{ unitId: TEAM_A1, position: 'MEMBER' }],
    [DEV_B1]: [{ unitId: TEAM_B1, position: 'MEMBER' }],
    [SALES_MATE]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
    [SALES_OTHER]: [{ unitId: SALES_TEAM_2, position: 'MEMBER' }],
    [BDT_HEAD]: [{ unitId: BDT_DEPT, position: 'HEAD' }],
    [SALES_MGR]: [{ unitId: SALES_DEPT, position: 'MANAGER' }],
    [OPS_MGR]: [{ unitId: T('02'), position: 'MANAGER' }],
  };
  // Raising and editing cells still need the grants (U-15); a status change no longer does (ADR 0024).
  const both = ['ISSUE_CREATE', 'ISSUE_UPDATE'];
  db.grants = Object.fromEntries(
    [SALES_LEAD, SALES_PERSON, MGR_A, TL_A1, CO_A1, DEV_ASSIGNED, DEV_OTHER, DEV_B1, ADMIN, SALES_OTHER, BDT_HEAD].map((id) => [id, both]),
  );
});

describe('autofill (ISS-02, ISS-03)', () => {
  it('returns the project fields for a known Order ID', async () => {
    const res = await api(DEV_ASSIGNED).get('/autofill?orderNumber=ORD-1');
    expect(res.body.data.found).toBe(true);
    expect(res.body.data.values).toMatchObject({ clientName: 'client_1', profileName: 'app_oreo', teamId: TEAM_A1, serviceLineId: SL_A });
  });

  it('says not found for an unknown Order ID and for a project the person cannot see', async () => {
    expect((await api(DEV_ASSIGNED).get('/autofill?orderNumber=NOPE')).body.data.found).toBe(false);
    expect((await api(DEV_B1).get('/autofill?orderNumber=ORD-1')).body.data.found).toBe(false);
  });
});

describe('raising an issue', () => {
  it('fills the row from the project and links it', async () => {
    const res = await api(SALES_PERSON).post('/', raise);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      projectId: PROJECT,
      clientName: 'client_1',
      profileName: 'app_oreo',
      category: 'Logo',
      teamId: TEAM_A1,
      serviceLineId: SL_A,
      status: 'OPEN',
      riskLevel: 'LOW',
      version: 0,
    });
    expect(db.activities.map((a) => a.type)).toEqual(['ISSUE_CREATED']);
    expect(db.audits).toMatchObject([{ entity: 'ISSUE', action: 'CREATE' }]);
  });

  it('keeps what the person typed over the autofill', async () => {
    const res = await api(SALES_PERSON).post('/', { ...raise, clientName: 'Typed Client', category: 'Banner' });
    expect(res.body.data).toMatchObject({ clientName: 'Typed Client', category: 'Banner', profileName: 'app_oreo' });
  });

  it('allows an Order ID that is not in the sheet when the client and service line are given', async () => {
    const res = await api(SALES_PERSON).post('/', {
      orderNumber: 'GHOST-9',
      summary: 'Unknown order',
      clientName: 'Someone',
      serviceLineId: SL_B,
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ projectId: null, serviceLineId: SL_B, teamId: null });
  });

  it('asks for the client and a real service line when there is no project', async () => {
    const base = { orderNumber: 'GHOST-9', summary: 'x' };
    expect((await api(SALES_PERSON).post('/', { ...base, serviceLineId: SL_B })).status).toBe(400);
    expect((await api(SALES_PERSON).post('/', { ...base, clientName: 'C' })).status).toBe(400);
    expect((await api(SALES_PERSON).post('/', { ...base, clientName: 'C', serviceLineId: TEAM_A1 })).status).toBe(400);
    expect(db.issues).toHaveLength(0);
  });

  it('needs a summary', async () => {
    expect((await api(SALES_PERSON).post('/', { orderNumber: 'ORD-1', summary: '  ' })).status).toBe(400);
  });

  it('is refused without the ISSUE_CREATE grant, for a Viewer, and for someone who cannot see the project', async () => {
    db.grants[SALES_PERSON] = [];
    expect((await api(SALES_PERSON).post('/', raise)).status).toBe(403);
    expect((await api(VIEWER).post('/', raise)).status).toBe(403);
    // DEV_B1 cannot see the project, so the Order ID counts as unknown and a service line is needed.
    expect((await api(DEV_B1).post('/', raise)).status).toBe(400);
    expect(db.issues).toHaveLength(0);
  });

  it('notifies the Manager, the Leaders and the assigned member, never the person who raised it or an unassigned member (ADR 0102 §16)', async () => {
    await api(SALES_PERSON).post('/', raise);
    expect(db.sent).toHaveLength(1);
    expect(db.sent[0].type).toBe('ISSUE_RAISED');
    expect(db.sent[0].to).toEqual([MGR_A, TL_A1, CO_A1, DEV_ASSIGNED].sort());

    db.sent = [];
    await api(TL_A1).post('/', raise);
    expect(db.sent[0].to).not.toContain(TL_A1);
  });

  it('notifies an extra-team member who is the assignee of one of the project\'s orders', async () => {
    // DEV_B1 is in TEAM_B1, an extra Operation team of the project, and is assigned to one of its orders.
    db.projects[0].extraTeams = [{ teamId: TEAM_B1 }];
    db.projects[0].orders = [{ assigneeId: DEV_B1 }];
    await api(SALES_PERSON).post('/', raise);
    expect(db.sent[0].to).toEqual([MGR_A, TL_A1, CO_A1, DEV_ASSIGNED, DEV_B1].sort());
  });

  it('tells only the service line Manager when there is no project', async () => {
    await api(SALES_PERSON).post('/', { orderNumber: 'GHOST-9', summary: 's', clientName: 'C', serviceLineId: SL_A });
    expect(db.sent[0].to).toEqual([MGR_A]);
  });

  it('needs a login', async () => {
    expect((await request(app).post('/api/v1/issues').send(raise)).status).toBe(401);
  });
});

describe('changing status (ISS-05, ISS-06)', () => {
  const raised = async () => (await api(SALES_PERSON).post('/', raise)).body.data as { id: string };
  // ADR 0080: Resolved needs a screenshot as proof, uploaded by the person resolving.
  const proof = (as: string) => [{ key: `ISSUE_ATTACHMENT/${as}/0f6e1c1a-0000-4000-8000-000000000001-proof.png`, name: 'proof.png', contentType: 'image/png', size: 10 }];
  const change = (as: string, id: string, body: { status?: string }) =>
    api(as).post(`/${id}/status`, body.status === 'RESOLVED' && !('attachments' in body) ? { ...body, attachments: proof(as) } : body);

  it.each([
    ['Team Leader', TL_A1],
    ['Co-leader', CO_A1],
    ['service line Manager', MGR_A],
    ['Super Admin', ADMIN],
    ['Operation department Manager', OPS_MGR],
    ['member with the current order, starting work', DEV_ASSIGNED],
  ])('%s can change the status', async (_n, who) => {
    const { id } = await raised();
    const res = await change(who, id, { version: 0, status: 'WIP', note: 'Looking into it' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'WIP', version: 1 });
  });

  // ADR 0102 §16: the Sales side and Viewers read it only; nobody but the Leader or Manager resolves it.
  it.each([
    ['Sales Lead', SALES_LEAD],
    ['Sales department Manager', SALES_MGR],
    ['the Sales member who raised it', SALES_PERSON],
    ['Viewer', VIEWER],
  ])('%s sees it but cannot change the status', async (_n, who) => {
    const { id } = await raised();
    expect((await change(who, id, { version: 0, status: 'WIP', note: 'Looking into it' })).status).toBe(403);
  });

  it('a member of the project’s Operation team may resolve it (2026-12-31)', async () => {
    const { id } = await raised();
    expect((await change(DEV_ASSIGNED, id, { version: 0, status: 'RESOLVED', note: 'Done' })).status).toBe(200);
    expect(db.issues[0].status).toBe('RESOLVED');
  });

  it('the raiser may cancel it while it is Open (ADR 0033)', async () => {
    const { id } = await raised();
    expect((await change(SALES_PERSON, id, { version: 0, status: 'CANCELLED', note: 'Raised by mistake' })).status).toBe(200);
  });

  it.each([
    ['developer of another service line', DEV_B1],
    ['team member who is not assigned', DEV_OTHER],
    ['person with no team', OUTSIDER],
    ['member of another sales team', SALES_OTHER],
    ['Head of another department', BDT_HEAD],
  ])('%s cannot see it, so gets 404', async (_n, who) => {
    const { id } = await raised();
    const res = await change(who, id, { version: 0, status: 'WIP', note: 'x' });
    expect(res.status).toBe(404);
    expect(db.issues[0].status).toBe('OPEN');
  });

  it('a Viewer cannot change it', async () => {
    const { id } = await raised();
    expect((await change(VIEWER, id, { version: 0, status: 'WIP', note: 'x' })).status).toBe(403);
    expect(db.issues[0].status).toBe('OPEN');
  });

  it('no longer needs the ISSUE_UPDATE grant (ADR 0024)', async () => {
    const { id } = await raised();
    db.grants[TL_A1] = ['ISSUE_CREATE'];
    expect((await change(TL_A1, id, { version: 0, status: 'WIP', note: 'x' })).status).toBe(200);
  });

  it('names the resolver in the history, on the issue and in the group line', async () => {
    const { id } = await raised();
    await change(TL_A1, id, { version: 0, status: 'RESOLVED', note: 'Sent the fixed logo' });
    const last = (await api(MGR_A).get(`/${id}/activities`)).body.data.at(-1);
    expect(last).toMatchObject({ type: 'STATUS_CHANGE', note: 'Sent the fixed logo', meta: { from: 'OPEN', to: 'RESOLVED' } });
    expect(last.actor).toMatchObject({ id: TL_A1 });
    expect(last.actor.name ?? last.actor.fullName).toBeTruthy();
    expect(last.createdAt).toBeTruthy();
    const detail = (await api(MGR_A).get(`/${id}`)).body.data;
    expect(detail.statusChangedBy).toMatchObject({ id: TL_A1 });
    expect(detail.statusChangedAt).toBeTruthy();
    const line = lines.find((l) => l.clientId === `issue-${id}-v1`)!;
    expect(line).toMatchObject({ conversationId: `group-${PROJECT}`, senderId: TL_A1 });
    expect(line.body).toBe(`User ${TL_A1.slice(-3)} changed the issue on ORD-1 from Open to Resolved: Sent the fixed logo`);
  });

  it('needs a note', async () => {
    const { id } = await raised();
    expect((await change(TL_A1, id, { version: 0, status: 'WIP', note: '' })).status).toBe(400);
    expect((await change(TL_A1, id, { version: 0, status: 'WIP' })).status).toBe(400);
    expect(db.issues[0].status).toBe('OPEN');
  });

  it('refuses a change to the same status', async () => {
    const { id } = await raised();
    expect((await change(TL_A1, id, { version: 0, status: 'OPEN', note: 'x' })).status).toBe(400);
  });

  it('records who, when, from, to and the note, and audits a resolve', async () => {
    const { id } = await raised();
    await change(TL_A1, id, { version: 0, status: 'RESOLVED', note: 'Client approved the new logo' });
    const history = (await api(MGR_A).get(`/${id}/activities`)).body.data;
    const last = history[history.length - 1];
    expect(last).toMatchObject({ type: 'STATUS_CHANGE', note: 'Client approved the new logo', meta: { from: 'OPEN', to: 'RESOLVED' } });
    expect(last.actor.id).toBe(TL_A1);
    expect(db.audits.map((a) => a.action)).toEqual(['CREATE', 'RESOLVE']);
    expect(db.issues[0].statusChangedById).toBe(TL_A1);
  });

  // ADR 0043, amended by ADR 0060 §5.4 (T-281): the Operation team and the profile's current holder, not the actor.
  // Other Sales members and Managers get no ordinary notice (Managers get escalations only).
  it('notifies the Operation team and the current holder, not the actor', async () => {
    const { id } = await raised();
    db.sent = [];
    await change(TL_A1, id, { version: 0, status: 'WIP', note: 'On it' });
    expect(db.sent[0].type).toBe('ISSUE_STATUS_CHANGED');
    // T-294: the Operation side is the order's assignee and helpers, plus the Ops Lead (the actor here). A plain member
    // (DEV_OTHER) and the Deputy (CO_A1) get no notice.
    expect([...db.sent[0].to].sort()).toEqual([SALES_PERSON, DEV_ASSIGNED].sort());
  });

  it('does not notify an assignee or sales person who cannot see the issue', async () => {
    db.projects[0].assignees.push({ userId: DEV_B1 });
    db.projects[0].salesPersonId = SALES_OTHER;
    const { id } = await raised();
    expect(db.sent[0].to).not.toContain(DEV_B1);
    db.sent = [];
    await change(TL_A1, id, { version: 0, status: 'WIP', note: 'On it' });
    expect(db.sent[0].to).not.toContain(DEV_B1);
    expect(db.sent[0].to).not.toContain(SALES_OTHER);
    expect(db.sent[0].to).toContain(DEV_ASSIGNED);
  });

  it('refuses a stale version with 409 and the newer row, and changes nothing', async () => {
    const { id } = await raised();
    await change(TL_A1, id, { version: 0, status: 'WIP', note: 'one' });
    const stale = await change(CO_A1, id, { version: 0, status: 'RESOLVED', note: 'two' });
    expect(stale.status).toBe(409);
    expect(stale.body.data).toMatchObject({ status: 'WIP', version: 1 });
    expect(db.issues[0].status).toBe('WIP');
  });
});

describe('editing a row', () => {
  const raised = async () => (await api(SALES_PERSON).post('/', raise)).body.data as { id: string };

  it('lets the person who raised it, and people who can resolve it, edit with the current version', async () => {
    const { id } = await raised();
    const a = await api(SALES_PERSON).patch(`/${id}`, { version: 0, summary: 'New summary', riskLevel: 'HIGH' });
    expect(a.status).toBe(200);
    expect(a.body.data).toMatchObject({ summary: 'New summary', riskLevel: 'HIGH', version: 1 });
    const b = await api(TL_A1).patch(`/${id}`, { version: 1, pmAction: 'Call the client' });
    expect(b.body.data).toMatchObject({ pmAction: 'Call the client', version: 2 });
    expect(db.activities.map((x) => x.type)).toEqual(['ISSUE_CREATED', 'ISSUE_UPDATED', 'ISSUE_UPDATED']);
  });

  it('refuses a stale version with 409 and the newer row', async () => {
    const { id } = await raised();
    await api(SALES_PERSON).patch(`/${id}`, { version: 0, summary: 'A' });
    const res = await api(TL_A1).patch(`/${id}`, { version: 0, summary: 'B' });
    expect(res.status).toBe(409);
    expect(res.body.data).toMatchObject({ summary: 'A', version: 1 });
  });

  it('refuses someone who neither raised it nor can resolve it', async () => {
    const { id } = await raised();
    // ADR 0102 §16: the assigned member edits; a team member who is not assigned does not see it.
    expect((await api(DEV_ASSIGNED).patch(`/${id}`, { version: 0, summary: 'x' })).status).toBe(200);
    expect((await api(DEV_OTHER).patch(`/${id}`, { version: 1, summary: 'x' })).status).toBe(404);
    expect((await api(VIEWER).patch(`/${id}`, { version: 0, summary: 'x' })).status).toBe(403);
    expect((await api(DEV_B1).patch(`/${id}`, { version: 0, summary: 'x' })).status).toBe(404);
  });

  it('refuses an empty change and a service line change on a linked row', async () => {
    const { id } = await raised();
    expect((await api(SALES_PERSON).patch(`/${id}`, { version: 0 })).status).toBe(400);
    expect((await api(SALES_PERSON).patch(`/${id}`, { version: 0, serviceLineId: SL_B })).status).toBe(400);
  });

  it('re-links the row when the Order ID changes', async () => {
    const { id } = await (async () =>
      (await api(SALES_PERSON).post('/', { orderNumber: 'GHOST-9', summary: 's', clientName: 'C', serviceLineId: SL_B })).body.data as { id: string })();
    const res = await api(SALES_PERSON).patch(`/${id}`, { version: 0, orderNumber: 'ORD-1' });
    expect(res.body.data).toMatchObject({ projectId: PROJECT, teamId: TEAM_A1, serviceLineId: SL_A });
  });
});

describe('who sees an issue', () => {
  it('shows a linked issue to the team, its Manager and its sales team, and hides it from others with a 404', async () => {
    const { id } = (await api(SALES_PERSON).post('/', raise)).body.data;
    const seen = [DEV_ASSIGNED, TL_A1, MGR_A, SALES_PERSON, SALES_LEAD, VIEWER, ADMIN];
    for (const who of seen) expect((await api(who).get(`/${id}`)).status).toBe(200);
    // T-334: a Sales member who does not hold the profile sees nothing either.
    for (const who of [DEV_OTHER, DEV_B1, OUTSIDER, SALES_OTHER, BDT_HEAD, SALES_MATE]) expect((await api(who).get(`/${id}`)).status).toBe(404);
    expect((await api(DEV_B1).get('/' + id + '/activities')).status).toBe(404);
  });

  it('shows an unlinked issue to its author, Super Admin, Viewer, the Sales Head and the service line Manager only', async () => {
    const { id } = (
      await api(SALES_PERSON).post('/', { orderNumber: 'GHOST-9', summary: 's', clientName: 'C', serviceLineId: SL_A })
    ).body.data;
    for (const who of [SALES_PERSON, ADMIN, VIEWER, SALES_LEAD, MGR_A]) expect((await api(who).get(`/${id}`)).status).toBe(200);
    for (const who of [DEV_ASSIGNED, DEV_B1, TL_A1, OUTSIDER]) expect((await api(who).get(`/${id}`)).status).toBe(404);
  });

  it('lets anyone who sees an unlinked issue change it (U-23 ends), and keeps others out', async () => {
    const { id } = (
      await api(SALES_PERSON).post('/', { orderNumber: 'GHOST-9', summary: 's', clientName: 'C', serviceLineId: SL_A })
    ).body.data;
    const post = (as: string, version: number) => api(as).post(`/${id}/status`, { version, status: 'WIP', note: 'n' });
    expect((await post(SALES_PERSON, 0)).status).toBe(200);
    expect((await api(MGR_A).post(`/${id}/status`, { version: 1, status: 'OPEN', note: 'n' })).status).toBe(200);
    expect((await post(TL_A1, 2)).status).toBe(404);
  });
});

describe('comments', () => {
  it('lets anyone who can see the issue comment, except a Viewer', async () => {
    const { id } = (await api(SALES_PERSON).post('/', raise)).body.data;
    expect((await api(DEV_ASSIGNED).post(`/${id}/comments`, { note: 'Any news?' })).status).toBe(201);
    expect((await api(VIEWER).post(`/${id}/comments`, { note: 'x' })).status).toBe(403);
    expect((await api(DEV_B1).post(`/${id}/comments`, { note: 'x' })).status).toBe(404);
    expect((await api(DEV_ASSIGNED).post(`/${id}/comments`, { note: ' ' })).status).toBe(400);
    expect(db.activities.filter((a) => a.type === 'COMMENT')).toHaveLength(1);
  });
});

describe('what the row says the person may do', () => {
  it('tells the screen who may edit cells and who may change the status', async () => {
    const { id } = (await api(SALES_PERSON).post('/', raise)).body.data;
    const flags = async (who: string) => {
      const d = (await api(who).get(`/${id}`)).body.data;
      return { canEdit: d.canEdit, canChangeStatus: d.canChangeStatus };
    };
    expect(await flags(SALES_PERSON)).toEqual({ canEdit: true, canChangeStatus: true });
    expect(await flags(TL_A1)).toEqual({ canEdit: true, canChangeStatus: true });
    expect(await flags(DEV_ASSIGNED)).toEqual({ canEdit: true, canChangeStatus: true }); // may start work only (ADR 0102 §16)
    expect(await flags(OPS_MGR)).toMatchObject({ canChangeStatus: true });
    expect(await flags(VIEWER)).toEqual({ canEdit: false, canChangeStatus: false });
    // ADR 0024: without ISSUE_UPDATE the cells lock; ADR 0033: the status stays with leaders and managers.
    db.grants[TL_A1] = ['ISSUE_CREATE'];
    expect(await flags(TL_A1)).toEqual({ canEdit: false, canChangeStatus: true });
  });
});
