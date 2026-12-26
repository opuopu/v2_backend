import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-223 / ADR 0048: move on both teams, bulk assign with re-link, the Profiles page list, the log and No team projects.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

vi.mock('../../src/modules/Profile/profile.sheet', async () => (await import('../helpers/profileSheet')).anySheet);
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const p = (n: string) => `pm_${tag}_${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `PM-${tag}-${name}`, fullName: `PM ${name}`, email: `pm-${tag}-${name}@example.test`.toLowerCase(), accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, manager: U, leadA: U, leadB: U, member: U, bdt: U;
let salesDept: string, teamA: string, teamB: string, sourceId: string;
const units: string[] = [];
const unit = async (name: string, type: 'DEPARTMENT' | 'TEAM', parentId: string | null, kind?: 'SALES' | 'BDT') => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId, departmentKind: kind ?? null }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const profile = (name: string, salesTeamId: string | null = null) => prisma.profile.create({ data: { name, salesTeamId }, select: { id: true } }).then((r) => r.id);
let n = 0;
const project = (profileName: string, profileId: string | null) =>
  prisma.project.create({
    data: {
      orderNumber: `PM-${tag}-${++n}`, projectKey: `pm-${tag}-${n}`, sourceId, rowHash: String(n), profileName, profileId, clientUserId: `PM-${tag}-c${n}`,
      status: 'WIP', orderDate: new Date('2026-11-01'), valueCents: 1n, lastSyncedAt: new Date(),
    },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));

beforeAll(async () => {
  [admin, manager, leadA, leadB, member, bdt] = await Promise.all([mk('admin', { systemRole: 'SUPER_ADMIN' }), mk('manager'), mk('leadA'), mk('leadB'), mk('member'), mk('bdt', { profileAccess: true })]);
  salesDept =
    (await prisma.orgUnit.findFirst({ where: { departmentKind: 'SALES', type: 'DEPARTMENT' }, select: { id: true } }))?.id ??
    (await unit('Sales', 'DEPARTMENT', null, 'SALES'));
  const bdtDept =
    (await prisma.orgUnit.findFirst({ where: { departmentKind: 'BDT', type: 'DEPARTMENT' }, select: { id: true } }))?.id ??
    (await unit('BDT', 'DEPARTMENT', null, 'BDT'));
  teamA = await unit('PM Team A', 'TEAM', salesDept);
  teamB = await unit('PM Team B', 'TEAM', salesDept);
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: salesDept, position: 'MANAGER' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: member.id, unitId: teamA, position: 'MEMBER' },
      { userId: bdt.id, unitId: bdtDept, position: 'MEMBER' },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `pm ${tag}`, isCurrent: false, createdById: admin.id },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `PM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `PM-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `pm_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('move and assign', () => {
  it('a Manager moves a profile between two teams of the department, with the log row', async () => {
    const id = await profile(p('mover'), teamB);
    const res = await request(app).post(`/api/v1/teams/${teamA}/profiles/move`).set(auth(manager.id)).send({ profileIds: [id] });
    expect(res.status).toBe(200);
    expect((await prisma.profile.findUnique({ where: { id } }))?.salesTeamId).toBe(teamA);
    const row = await prisma.auditLog.findFirst({ where: { entityId: id, action: 'PROFILE_MOVE' } });
    expect(row?.meta).toMatchObject({ name: p('mover'), fromTeamId: teamB, toTeamId: teamA });
  });

  it('a Lead cannot move or bulk assign', async () => {
    const id = await profile(p('lead_try'), teamB);
    expect((await request(app).post(`/api/v1/teams/${teamA}/profiles/move`).set(auth(leadA.id)).send({ profileIds: [id] })).status).toBe(403);
    expect((await request(app).post('/api/v1/profiles/assign').set(auth(leadA.id)).send({ teamId: teamA, profileIds: [id] })).status).toBe(403);
  });

  it('bulk assign puts unassigned profiles in a team and re-links their projects', async () => {
    const a = await profile(p('free_a'));
    const b = await profile(p('free_b'));
    await prisma.project.updateMany({ where: { profileId: a }, data: { profileId: null } });
    const pr = await project(p('FREE_A'), null);
    const res = await request(app).post('/api/v1/profiles/assign').set(auth(manager.id)).send({ teamId: teamA, profileIds: [a, b] });
    expect(res.status).toBe(200);
    expect(res.body.data.moved).toHaveLength(2);
    expect(res.body.data.linkedProjects).toBe(1);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: pr.id } })).profileId).toBe(a);
  });
});

describe('Profiles page list', () => {
  it('ADR 0098: a Lead sees and adds to the own team only; a member and an outsider are refused', async () => {
    const own = await profile(p('lead_own'), teamA);
    const other = await profile(p('lead_other'), teamB);
    const free = await profile(p('lead_free'));
    const res = await get(leadA, `/profiles/manage?limit=100&q=pm_${tag}_lead_`);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((r: { id: string }) => r.id);
    expect(ids).toContain(own);
    expect(ids).not.toContain(other);
    expect(ids).not.toContain(free);
    expect(res.body.data[0].canMove).toBe(false);

    const opt = (await get(leadA, '/profiles/options')).body.data;
    expect(opt.teams.map((t: U) => t.id)).toEqual([teamA]);
    expect(opt).toMatchObject({ moveTeams: [], canAddWithoutTeam: false, canSetOpsTeam: false });
    expect(opt.unassigned.map((x: U) => x.id)).toContain(free);

    const add = (team: string) => request(app).post(`/api/v1/teams/${team}/profiles`).set(auth(leadA.id)).send({ names: p('lead_new') });
    expect((await add(teamB)).status).toBe(403);
    expect((await add(teamA)).status).toBe(200);
    expect((await request(app).post('/api/v1/profiles').set(auth(leadA.id)).send({ name: p('lead_noteam') })).status).toBe(403);
    expect((await get(member, '/profiles/manage')).status).toBe(403);
    expect((await get(member, '/profiles/options')).status).toBe(403);
  });

  it('ADR 0098: anyone in BDT manages every profile like Super Admin', async () => {
    const id = await profile(p('bdt_x'), teamB);
    const post = (path: string, body: object) => request(app).post(`/api/v1${path}`).set(auth(bdt.id)).send(body);
    const row = (await get(bdt, `/profiles/manage?q=${p('bdt_x')}`)).body.data[0];
    expect(row).toMatchObject({ id, canMove: true });
    expect((await get(bdt, '/profiles/options')).body.data).toMatchObject({ canAddWithoutTeam: true, canSetOpsTeam: true });
    expect((await post('/profiles', { name: p('bdt_new') })).status).toBe(201);
    expect((await post('/profiles/assign', { teamId: teamA, profileIds: [id] })).status).toBe(200);
    expect((await prisma.profile.findUniqueOrThrow({ where: { id } })).salesTeamId).toBe(teamA);
    expect((await request(app).patch(`/api/v1/profiles/${id}`).set(auth(bdt.id)).send({ name: p('bdt_y') })).status).toBe(200);
    expect((await request(app).get('/api/v1/auth/me/access').set(auth(bdt.id))).body.data.capabilities.canManageProfiles).toBe(true);
  });

  it('lists for a Sales Manager', async () => {
    expect((await get(manager, '/profiles/manage')).status).toBe(200);
  });

  it('filters by Unassigned, team, No projects and search, with aliases; T-408: only the Super Admin gets canDelete', async () => {
    const free = await profile(p('lonely'));
    await prisma.profile.update({ where: { id: free }, data: { name: p('lonely2') } });
    const used = await profile(p('busy'), teamB);
    await project(p('busy'), used);

    const un = await get(manager, `/profiles/manage?unassigned=1&q=${p('lonely')}`);
    expect(un.body.data.map((r: { id: string }) => r.id)).toEqual([free]);
    expect(un.body.data[0]).toMatchObject({ name: p('lonely2'), aliases: [p('lonely')], team: null, projectCount: 0, canDelete: false });

    const team = await get(manager, `/profiles/manage?teamId=${teamB}&q=${p('busy')}`);
    expect(team.body.data[0]).toMatchObject({ id: used, projectCount: 1, wipCount: 1, holder: null, canDelete: false, team: { id: teamB } });

    const none = await get(manager, `/profiles/manage?noProjects=1&q=pm_${tag}`);
    expect(none.body.data.map((r: { id: string }) => r.id)).not.toContain(used);

  });

  it('pages with a cursor', async () => {
    for (const k of ['pg1', 'pg2', 'pg3']) await profile(p(k));
    const first = await get(admin, `/profiles/manage?q=${p('pg')}&limit=2`);
    expect(first.body.data).toHaveLength(2);
    const next = await get(admin, `/profiles/manage?q=${p('pg')}&limit=2&cursor=${first.body.meta.nextCursor}`);
    expect(next.body.data).toHaveLength(1);
    expect(next.body.meta.nextCursor).toBeNull();
    // ADR 0102 §19: numbered pages for the table.
    const second = await get(admin, `/profiles/manage?q=${p('pg')}&limit=2&page=2`);
    expect(second.body.data).toHaveLength(1);
    expect(second.body.meta).toEqual({ page: 2, limit: 2, total: 3, totalPage: 2 });
  });
});

describe('log', () => {
  it('shows rows with names; a Lead sees only their own team', async () => {
    await request(app).post(`/api/v1/teams/${teamA}/profiles`).set(auth(leadA.id)).send({ names: p('log_a') });
    await request(app).post(`/api/v1/teams/${teamB}/profiles`).set(auth(leadB.id)).send({ names: p('log_b') });
    const id = (await prisma.profile.findFirstOrThrow({ where: { name: p('log_a') } })).id;
    await request(app).patch(`/api/v1/profiles/${id}`).set(auth(leadA.id)).send({ name: p('log_a2') });

    const mine = await get(leadA, `/profiles/log?teamId=${teamA}`);
    expect(mine.status).toBe(200);
    const names = mine.body.data.map((r: { name: string }) => r.name);
    expect(names).toContain(p('log_a2'));
    expect(names).not.toContain(p('log_b'));
    const renamed = mine.body.data.find((r: { action: string }) => r.action === 'PROFILE_RENAME');
    expect(renamed).toMatchObject({ fromName: p('log_a'), toName: p('log_a2'), teamName: `PM Team A ${tag}`, actorName: 'PM leadA' });

    expect((await get(leadA, `/profiles/log?teamId=${teamB}`)).status).toBe(403);
    // ADR 0098: a Lead's log without a team is the own teams' log.
    const own = await get(leadA, '/profiles/log?limit=100');
    expect(own.status).toBe(200);
    expect(own.body.data.map((r: { name: string }) => r.name)).not.toContain(p('log_b'));
    const all = await get(manager, '/profiles/log?limit=100');
    expect(all.body.data.map((r: { name: string }) => r.name)).toEqual(expect.arrayContaining([p('log_a2'), p('log_b')]));
  });
});

describe('No team projects', () => {
  it('Sales Managers see them under salesTeam=none; a Lead gets an empty list', async () => {
    await prisma.sheetSource.update({ where: { id: sourceId }, data: { isCurrent: false } });
    const loose = await project(p('nobody'), null);
    // The list shows the current month only; point the project at the current source if one exists.
    const current = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
    if (current) await prisma.project.update({ where: { id: loose.id }, data: { sourceId: current.id } });
    const asMgr = await get(manager, `/projects?salesTeam=none&search=PM-${tag}&limit=100`);
    expect(asMgr.status).toBe(200);
    if (current) expect(asMgr.body.data.map((r: { id: string }) => r.id)).toContain(loose.id);
    const asLead = await get(leadA, `/projects?salesTeam=none&search=PM-${tag}&limit=100`);
    expect(asLead.body.data).toEqual([]);
    const one = await get(manager, `/projects/${loose.id}`);
    expect(one.status).toBe(200);
  });
});
