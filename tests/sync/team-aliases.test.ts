import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    aliases: [] as Row[],
    issues: [] as Row[],
    kamRows: [] as Row[],
    audits: [] as Row[],
  };
  let seq = 0;
  const id = () => `93000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const view = (r: Row) => ({ id: r.id, text: r.text, createdAt: r.createdAt, teamId: r.teamId, team: { id: r.teamId, name: r.teamId } });
  const matches = (i: Row, where: Row) => {
    const r = where.reason;
    const reasonOk = !r || (typeof r === 'string' ? i.reason === r : r.in ? r.in.includes(i.reason) : !r.notIn.includes(i.reason));
    return reasonOk && (where.resolvedAt === null ? i.resolvedAt === null : i.resolvedAt !== null);
  };
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    user: {
      findMany: async ({ where }: Row) =>
        db.users.filter((u) => u.employeeId && where.employeeId.in.includes(u.employeeId)).map((u) => ({ employeeId: u.employeeId, fullName: u.fullName ?? 'Sales Person' })),
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? { ...u, memberships: db.members[u.id] ?? [], toolPermissions: [], complaintManager: null }
          : null;
      },
    },
    orgUnit: {
      findMany: async () => [
        { id: '30000000-0000-4000-8000-0000000000a1', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: '30000000-0000-4000-8000-0000000000a2', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
        { id: '30000000-0000-4000-8000-0000000000a3', type: 'SERVICE_LINE', departmentKind: null, parentId: '30000000-0000-4000-8000-0000000000a2', isActive: true },
        { id: '30000000-0000-4000-8000-0000000000a4', type: 'SERVICE_LINE', departmentKind: null, parentId: '30000000-0000-4000-8000-0000000000a2', isActive: true },
        { id: '30000000-0000-4000-8000-0000000000a5', type: 'TEAM', departmentKind: null, parentId: '30000000-0000-4000-8000-0000000000a3', isActive: true, name: 'Code Crafters' },
        { id: '30000000-0000-4000-8000-0000000000a6', type: 'TEAM', departmentKind: null, parentId: '30000000-0000-4000-8000-0000000000a4', isActive: true },
        { id: '30000000-0000-4000-8000-0000000000a7', type: 'TEAM', departmentKind: null, parentId: '30000000-0000-4000-8000-0000000000a1', isActive: true, name: 'Old Sales' },
      ],
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
    teamAlias: {
      findMany: async ({ skip = 0, take = 20 }: Row) =>
        [...db.aliases].sort((a, b) => a.text.localeCompare(b.text)).slice(skip, skip + take).map(view),
      count: async () => db.aliases.length,
      findUnique: async ({ where }: Row) =>
        db.aliases.find((a) => (where.id ? a.id === where.id : a.text === where.text)) ?? null,
      create: async ({ data }: Row) => {
        const row = { id: id(), createdAt: new Date(), ...data };
        db.aliases.push(row);
        return view(row);
      },
      update: async ({ where, data }: Row) => {
        const r = db.aliases.find((a) => a.id === where.id)!;
        Object.assign(r, data);
        return view(r);
      },
      delete: async ({ where }: Row) => {
        db.aliases = db.aliases.filter((a) => a.id !== where.id);
      },
    },
    kamRow: { findMany: async () => db.kamRows },
    syncIssue: {
      findMany: async ({ where }: Row) => db.issues.filter((i) => matches(i, where)),
      count: async ({ where }: Row) => db.issues.filter((i) => matches(i, where)).length,
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = p(1);
const OPS_HEAD = p(2);
const SL_A_HEAD = p(3);
const SALES_HEAD = p(4);
const MEMBER = p(5);
const VIEWER = p(6);
const TEAM_A = '30000000-0000-4000-8000-0000000000a5';
const SALES_TEAM = '30000000-0000-4000-8000-0000000000a7';
const TEAM_B = '30000000-0000-4000-8000-0000000000a6';

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole: string) => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const get = (as: string, url: string) => request(app).get(url).set('Authorization', auth(as));
const post = (as: string, body: object) =>
  request(app).post('/api/v1/team-aliases').set('Authorization', auth(as)).send(body);

beforeEach(() => {
  invalidateOrgTree();
  db.aliases = [];
  db.issues = [];
  db.kamRows = [];
  db.audits = [];
  db.users = [
    person(ADMIN, 'SUPER_ADMIN'),
    person(OPS_HEAD, 'USER'),
    person(SL_A_HEAD, 'USER'),
    person(SALES_HEAD, 'USER'),
    person(MEMBER, 'USER'),
    person(VIEWER, 'VIEWER'),
  ];
  db.members = {
    [OPS_HEAD]: [{ unitId: '30000000-0000-4000-8000-0000000000a2', position: 'HEAD' }],
    [SL_A_HEAD]: [{ unitId: '30000000-0000-4000-8000-0000000000a3', position: 'HEAD' }],
    [SALES_HEAD]: [{ unitId: '30000000-0000-4000-8000-0000000000a1', position: 'HEAD' }],
    [MEMBER]: [{ unitId: '30000000-0000-4000-8000-0000000000a5', position: 'MEMBER' }],
  };
});

describe('team names', () => {
  it('lets Super Admin and a Head with a sphere over the team map a text', async () => {
    expect((await post(ADMIN, { text: 'FSD Team 4 | Rifat', teamId: TEAM_A })).status).toBe(201);
    expect((await post(OPS_HEAD, { text: 'Other', teamId: TEAM_B })).status).toBe(201);
    expect((await post(SL_A_HEAD, { text: 'Third', teamId: TEAM_A })).status).toBe(201);
  });

  it('maps only to an Operation team, and lets a wrong older mapping be moved or removed', async () => {
    const refused = await post(ADMIN, { text: 'Ghost | Sam', teamId: SALES_TEAM });
    expect([refused.status, refused.body.message]).toEqual([400, 'Pick an Operation team']);
    expect(db.aliases).toHaveLength(0);
    const url = (id: string) => `/api/v1/team-aliases/${id}`;
    db.aliases = ['94000000-0000-4000-8000-000000000001', '94000000-0000-4000-8000-000000000002'].map((id, i) => ({ id, text: `old ${i}`, teamId: SALES_TEAM, createdAt: new Date() }));
    const [a, b] = db.aliases.map((x) => x.id as string);
    const patch = (teamId: string) => request(app).patch(url(a)).set('Authorization', auth(ADMIN)).send({ teamId });
    expect((await patch(SALES_TEAM)).status).toBe(400);
    expect((await patch(TEAM_A)).status).toBe(200);
    expect((await request(app).delete(url(b)).set('Authorization', auth(ADMIN))).status).toBe(200);
  });

  it('refuses a Head over another service line, the Sales Head, a member and the Viewer', async () => {
    expect((await post(SL_A_HEAD, { text: 'x', teamId: TEAM_B })).status).toBe(403);
    for (const who of [SALES_HEAD, MEMBER, VIEWER]) expect((await post(who, { text: 'x', teamId: TEAM_A })).status).toBe(403);
    expect(db.aliases).toHaveLength(0);
  });

  it('stores one spelling and refuses a repeat in any case or spacing', async () => {
    const first = await post(ADMIN, { text: '  FSD   Team 4 | Rifat ', teamId: TEAM_A });
    expect(db.aliases[0].text).toBe('fsd team 4 | rifat');
    expect(first.status).toBe(201);
    expect((await post(ADMIN, { text: 'fsd team 4 | RIFAT', teamId: TEAM_B })).status).toBe(409);
    expect(db.aliases).toHaveLength(1);
  });

  it('needs the right over both the old and the new team to move a mapping', async () => {
    await post(ADMIN, { text: 'a', teamId: TEAM_A });
    const id = db.aliases[0].id;
    const patch = (as: string, teamId: string) =>
      request(app).patch(`/api/v1/team-aliases/${id}`).set('Authorization', auth(as)).send({ teamId });
    expect((await patch(SL_A_HEAD, TEAM_B)).status).toBe(403);
    expect((await patch(OPS_HEAD, TEAM_B)).status).toBe(200);
    expect(db.aliases[0].teamId).toBe(TEAM_B);
    expect((await patch(SL_A_HEAD, TEAM_A)).status).toBe(403);
  });

  it('removes a mapping only for someone with the right over its team, and audits every change', async () => {
    await post(ADMIN, { text: 'a', teamId: TEAM_B });
    const id = db.aliases[0].id;
    const del = (as: string) => request(app).delete(`/api/v1/team-aliases/${id}`).set('Authorization', auth(as));
    expect((await del(SL_A_HEAD)).status).toBe(403);
    expect((await del(OPS_HEAD)).status).toBe(200);
    expect(db.aliases).toHaveLength(0);
    expect(db.audits.map((a) => a.action)).toEqual(['CREATE', 'DELETE']);
    expect(db.audits.every((a) => a.entity === 'TEAM_ALIAS')).toBe(true);
    expect((await del(OPS_HEAD)).status).toBe(404);
  });

  it('lists mappings only for people who can map', async () => {
    await post(ADMIN, { text: 'a', teamId: TEAM_A });
    expect((await get(SL_A_HEAD, '/api/v1/team-aliases')).body.data).toHaveLength(1);
    for (const who of [SALES_HEAD, MEMBER, VIEWER]) expect((await get(who, '/api/v1/team-aliases')).status).toBe(403);
    expect((await request(app).get('/api/v1/team-aliases')).status).toBe(401);
  });
});

describe('sync issues', () => {
  beforeEach(() => {
    const issue = (reason: string, detail: string | null, resolvedAt: Date | null = null) => ({
      id: `i-${db.issues.length}`,
      sheetRow: db.issues.length + 2,
      orderNumber: `O${db.issues.length}`,
      reason,
      detail,
      rawRow: [],
      firstSeenAt: new Date(),
      resolvedAt,
    });
    db.issues.push(issue('UNKNOWN_TEAM', 'Ghost Team'));
    db.issues.push(issue('UNKNOWN_TEAM', 'Ghost Team'));
    db.issues.push(issue('UNKNOWN_TEAM', 'Other Team'));
    db.issues.push(issue('BAD_VALUE', 'Order status: Done'));
    db.issues.push(issue('UNKNOWN_TEAM', 'Old Team', new Date()));
  });

  it('shows open issues, filters by reason and can show resolved ones', async () => {
    expect((await get(ADMIN, '/api/v1/sync-issues')).body.data).toHaveLength(4);
    expect((await get(ADMIN, '/api/v1/sync-issues?reason=BAD_VALUE')).body.data).toHaveLength(1);
    expect((await get(ADMIN, '/api/v1/sync-issues?resolved=true')).body.data).toHaveLength(1);
    expect((await get(ADMIN, '/api/v1/sync-issues?reason=NOPE')).status).toBe(400);
  });

  it('shows the three main problems by default scope, and the rest under other', async () => {
    db.issues.push({ id: 'i-instr', sheetRow: 80, orderNumber: 'M1', reason: 'MISSING_INSTRUCTION_SHEET', detail: null, rawRow: [], firstSeenAt: new Date(), resolvedAt: null });
    db.issues.push({ id: 'i-amt', sheetRow: 81, orderNumber: 'M2', reason: 'BAD_AMOUNT', detail: null, rawRow: [], firstSeenAt: new Date(), resolvedAt: null });
    const main = (await get(ADMIN, '/api/v1/sync-issues?scope=main')).body.data.map((r: { reason: string }) => r.reason);
    expect(main.sort()).toEqual(['BAD_AMOUNT', 'MISSING_INSTRUCTION_SHEET', 'UNKNOWN_TEAM', 'UNKNOWN_TEAM', 'UNKNOWN_TEAM']);
    const other = (await get(ADMIN, '/api/v1/sync-issues?scope=other')).body.data.map((r: { reason: string }) => r.reason);
    expect(other).toEqual(['BAD_VALUE']);
  });

  it('names the sales person who owns each row, and never returns the raw cells', async () => {
    db.users.push({ id: 'u-owner', employeeId: 'E100', fullName: 'Sam Seller' });
    db.issues.push({ id: 'i-owner', sheetRow: 90, orderNumber: 'OWN1', reason: 'BAD_VALUE', detail: 'Order status: Done', rawRow: { cells: ['secret', 'cells'], employeeId: 'e100' }, firstSeenAt: new Date(), resolvedAt: null });
    db.issues.push({ id: 'i-ghost', sheetRow: 91, orderNumber: 'OWN2', reason: 'UNKNOWN_EMPLOYEE', detail: 'E999', rawRow: { cells: [], employeeId: 'E999' }, firstSeenAt: new Date(), resolvedAt: null });
    const rows = (await get(ADMIN, '/api/v1/sync-issues?limit=50')).body.data as Record<string, unknown>[];
    expect(rows.find((r) => r.id === 'i-owner')).toMatchObject({ owner: { employeeId: 'e100', fullName: 'Sam Seller' } });
    expect(rows.find((r) => r.id === 'i-ghost')).toMatchObject({ owner: { employeeId: 'E999', fullName: null } });
    expect(rows.find((r) => r.id === 'i-0')).toMatchObject({ owner: null });
    for (const r of rows) expect(r).not.toHaveProperty('rawRow');
  });

  it('lists each team name of the sheet that is no team here, from the sheet copy', async () => {
    const texts = ['Ghost Team | Sam', 'ghost  team | SAM', 'Other Team', 'Code Crafters | Jusef', 'FSD Team 4 | Rifat', '', '  ', 'Old Sales | Lee'];
    db.kamRows = texts.map((t) => ({ values: { 'Delivered By': t } }));
    await post(ADMIN, { text: 'FSD Team 4 | Rifat', teamId: TEAM_A });
    const unmapped = async () => (await get(OPS_HEAD, '/api/v1/sync-issues/unmapped-teams')).body.data;
    // Found by name (Code Crafters), by mapping (FSD Team 4) and empty cells are not waiting; old sync issues do not count.
    // A Sales team of the same name is not the Operation team the sheet means.
    expect(await unmapped()).toEqual([
      { text: 'Ghost Team | Sam', rowCount: 2 },
      { text: 'Old Sales | Lee', rowCount: 1 },
      { text: 'Other Team', rowCount: 1 },
    ]);
    await post(ADMIN, { text: 'Ghost Team | Sam', teamId: TEAM_A });
    expect(await unmapped()).toEqual([
      { text: 'Old Sales | Lee', rowCount: 1 },
      { text: 'Other Team', rowCount: 1 },
    ]);
  });

  it('is visible to Super Admin, the Sales Head and mapping Heads only', async () => {
    for (const who of [ADMIN, SALES_HEAD, OPS_HEAD, SL_A_HEAD]) expect((await get(who, '/api/v1/sync-issues')).status).toBe(200);
    for (const who of [MEMBER, VIEWER]) {
      expect((await get(who, '/api/v1/sync-issues')).status).toBe(403);
      expect((await get(who, '/api/v1/sync-issues/unmapped-teams')).status).toBe(403);
    }
    expect((await request(app).get('/api/v1/sync-issues')).status).toBe(401);
  });
});
