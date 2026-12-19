import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-174 / ADR 0036: bulk add, move and remove of a Sales team's profiles, and case/space-insensitive matching.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { buildRelinkPlan, applyRelinkPlan } from '../../scripts/relink-profiles';
vi.mock('../../src/modules/Profile/profile.sheet', async () => (await import('../helpers/profileSheet')).anySheet);
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { normaliseProfileName } from '../../src/lib/profileName';
import { parseRow } from '../../src/modules/Sync/kam.row';

const tag = randomUUID().slice(0, 8);
const p = (n: string) => `tp_${tag}_${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `TP-${tag}-${name}`, fullName: `TP ${name}`, email: `tp-${tag}-${name}@example.test`.toLowerCase(), accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, manager: U, leadA: U, leadB: U, member: U, opsUser: U;
let salesDept: string, teamA: string, teamB: string, opsDept: string, opsLine: string, opsTeam: string;
let sourceId: string;
const made: { depts: string[]; units: string[]; sources: string[] } = { depts: [], units: [], sources: [] };

const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};
const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.depts.push(created.id);
  return created.id;
};
const post = (as: U, team: string, path: string, body: object) =>
  request(app).post(`/api/v1/teams/${team}/profiles${path}`).set(auth(as.id)).send(body);
const profileByName = (name: string) => prisma.profile.findMany({ where: { name: { equals: name, mode: 'insensitive' } } });

beforeAll(async () => {
  [admin, manager, leadA, leadB, member, opsUser] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('manager'),
    mk('leadA'),
    mk('leadB'),
    mk('member'),
    mk('ops'),
  ]);
  salesDept = await dept('SALES');
  opsDept = await dept('OPERATION');
  teamA = await unit('Team A', 'TEAM', salesDept);
  teamB = await unit('Team B', 'TEAM', salesDept);
  opsLine = await unit('Ops line', 'SERVICE_LINE', opsDept);
  opsTeam = await unit('Ops team', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: salesDept, position: 'MANAGER' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: member.id, unitId: teamA },
      { userId: opsUser.id, unitId: opsTeam },
    ],
  });
  invalidateOrgTree();
  const year = 2400 + Math.floor(Math.random() * 500);
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(year, 5, 1)), spreadsheetId: 'x', tabName: `tp ${tag}`, isCurrent: false, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `TP-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `TP-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `tp_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.units } } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.$disconnect();
});

describe('bulk add', () => {
  it('splits on commas and new lines, dedupes, creates and keeps the typed name', async () => {
    const res = await post(leadA, teamA, '', { names: `${p('one')}, ${p('two')}\n${p('ONE')}\n  ${p('three')}  \n\n` });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.added.map((x: { name: string }) => x.name).sort()).toEqual([p('one'), p('three'), p('two')]);
    expect(d.alreadyAssigned).toEqual([]);
    expect(d.alreadyHere).toEqual([]);
    const row = await prisma.profile.findFirst({ where: { name: p('three') } });
    expect(row?.salesTeamId).toBe(teamA);
  });

  it('lists already-here and already-assigned (case-insensitive) and never takes from another team', async () => {
    const res = await post(leadB, teamB, '', { names: `${p('ONE')}, ${p('fresh')}` });
    expect(res.status).toBe(200);
    expect(res.body.data.added.map((x: { name: string }) => x.name)).toEqual([p('fresh')]);
    expect(res.body.data.alreadyAssigned).toHaveLength(1);
    expect(res.body.data.alreadyAssigned[0]).toMatchObject({ name: p('one'), teamName: `Team A ${tag}` });
    const stillA = await prisma.profile.findFirst({ where: { name: p('one') } });
    expect(stillA?.salesTeamId).toBe(teamA);

    const again = await post(leadA, teamA, '', { names: p('one') });
    expect(again.body.data.alreadyHere).toHaveLength(1);
    expect(again.body.data.added).toEqual([]);
  });

  it('assigns a free profile and reuses the existing one for a differently typed name', async () => {
    await prisma.profile.create({ data: { name: p('free_cake') } });
    const res = await post(manager, teamB, '', { names: `${p('FREE_CAKE')}` });
    expect(res.body.data.added).toHaveLength(1);
    expect(res.body.data.added[0].name).toBe(p('free_cake'));
    expect(await profileByName(p('free_cake'))).toHaveLength(1);
  });

  it('writes an audit row per add', async () => {
    const rows = await prisma.auditLog.findMany({ where: { action: 'PROFILE_ADD', actorId: leadA.id } });
    expect(rows.length).toBe(3);
  });
});

describe('who may', () => {
  it('Super Admin and the Sales Manager may add to any Sales team', async () => {
    expect((await post(admin, teamA, '', { names: p('by_admin') })).status).toBe(200);
    expect((await post(manager, teamA, '', { names: p('by_manager') })).status).toBe(200);
  });

  it('a Lead is refused on another team, a member and an Operation user are refused', async () => {
    expect((await post(leadA, teamB, '', { names: p('x1') })).status).toBe(403);
    expect((await post(member, teamA, '', { names: p('x2') })).status).toBe(403);
    expect((await post(opsUser, teamA, '', { names: p('x3') })).status).toBe(403);
    expect(await profileByName(p('x1'))).toHaveLength(0);
  });

  it('refuses a team that is not a Sales team', async () => {
    expect((await post(admin, opsTeam, '', { names: p('x4') })).status).toBe(404);
  });

  it('lists a team profiles for those people only', async () => {
    const ok = await request(app).get(`/api/v1/teams/${teamA}/profiles`).set(auth(leadA.id));
    expect(ok.status).toBe(200);
    expect(ok.body.data.length).toBeGreaterThanOrEqual(3);
    expect((await request(app).get(`/api/v1/teams/${teamA}/profiles`).set(auth(leadB.id))).status).toBe(403);
  });
});

describe('move', () => {
  it('lets Super Admin and the Sales Manager move a profile that another team holds', async () => {
    const one = await prisma.profile.findFirstOrThrow({ where: { name: p('one') } });
    const res = await post(manager, teamB, '/move', { profileIds: [one.id] });
    expect(res.status).toBe(200);
    expect(res.body.data.moved).toHaveLength(1);
    expect((await prisma.profile.findUniqueOrThrow({ where: { id: one.id } })).salesTeamId).toBe(teamB);
    const back = await post(admin, teamA, '/move', { profileIds: [one.id] });
    expect(back.body.data.moved).toHaveLength(1);
    const audits = await prisma.auditLog.findMany({ where: { action: 'PROFILE_MOVE', entityId: one.id } });
    expect(audits).toHaveLength(2);
  });

  it('refuses a Lead and a member', async () => {
    const two = await prisma.profile.findFirstOrThrow({ where: { name: p('two') } });
    expect((await post(leadB, teamB, '/move', { profileIds: [two.id] })).status).toBe(403);
    expect((await post(leadA, teamA, '/move', { profileIds: [two.id] })).status).toBe(403);
    expect((await post(member, teamA, '/move', { profileIds: [two.id] })).status).toBe(403);
    expect((await prisma.profile.findUniqueOrThrow({ where: { id: two.id } })).salesTeamId).toBe(teamA);
  });
});

describe('remove', () => {
  it('unassigns, keeps the profile and its projects, and audits', async () => {
    const prof = await prisma.profile.findFirstOrThrow({ where: { name: p('two') } });
    const project = await prisma.project.create({
      data: {
        orderNumber: `TP-${tag}-keep`, sourceId, rowHash: 'keep', profileName: prof.name, profileId: prof.id, clientUserId: `c-${tag}`,
        deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'),
        valueCents: 1000n, lastSyncedAt: new Date(),
      },
      select: { id: true },
    });
    expect((await request(app).delete(`/api/v1/teams/${teamA}/profiles/${prof.id}`).set(auth(leadB.id))).status).toBe(403);
    const res = await request(app).delete(`/api/v1/teams/${teamA}/profiles/${prof.id}`).set(auth(leadA.id));
    expect(res.status).toBe(200);
    const after = await prisma.profile.findUniqueOrThrow({ where: { id: prof.id } });
    expect(after.salesTeamId).toBeNull();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).profileId).toBe(prof.id);
    expect(await prisma.auditLog.count({ where: { action: 'PROFILE_REMOVE', entityId: prof.id } })).toBe(1);
    expect((await request(app).delete(`/api/v1/teams/${teamA}/profiles/${prof.id}`).set(auth(leadA.id))).status).toBe(404);
  });
});

describe('matching', () => {
  it('normaliseProfileName ignores case and leading, trailing and repeated spaces', () => {
    expect(normaliseProfileName('  App_Cake   Fiverr ')).toBe('app_cake fiverr');
  });

  it('the KAM row lookup links "App_Cake_Fiverr " to app_cake_fiverr', () => {
    const columns = { required: { clientUserId: 0, profileName: 1 }, optional: {} } as never;
    const lookups = {
      employees: new Map(),
      aliases: new Map(),
      teamNames: new Map(),
      profiles: new Map([[normaliseProfileName('app_cake_fiverr'), 'prof-9']]),
    } as never;
    const res = parseRow(['client1', 'App_Cake_Fiverr '], columns, lookups);
    expect(res.kind === 'row' && res.row.profileId).toBe('prof-9');
  });

  it('creating "App_Cake " reuses the existing app_cake profile', async () => {
    const name = p('app_cake');
    await prisma.profile.create({ data: { name } });
    const res = await request(app).post('/api/v1/profiles').set(auth(admin.id)).send({ name: `${name.toUpperCase()} ` });
    expect(res.status).toBe(409);
    expect(await profileByName(name)).toHaveLength(1);
  });

  it('relink links unlinked projects by normalised name and reports the count', async () => {
    const prof = await prisma.profile.create({ data: { name: p('relink_me') }, select: { id: true } });
    const mkProject = (n: string, profileName: string, profileId: string | null) =>
      prisma.project.create({
        data: {
          orderNumber: `TP-${tag}-${n}`, sourceId, rowHash: n, profileName, profileId, clientUserId: `c-${tag}-${n}`,
          deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'),
          valueCents: 1000n, lastSyncedAt: new Date(),
        },
        select: { id: true },
      });
    const a = await mkProject('r1', ` ${p('RELINK_ME')} `, null);
    const b = await mkProject('r2', p('relink_me'), null);
    const other = await mkProject('r3', p('no_such_profile'), null);
    const plan = await buildRelinkPlan(prisma as never);
    const mine = { ...plan, links: plan.links.filter((l) => [a.id, b.id, other.id].includes(l.projectId)) };
    expect(mine.links).toHaveLength(2);
    expect(await applyRelinkPlan(prisma as never, mine)).toBe(2);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: a.id } })).profileId).toBe(prof.id);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: other.id } })).profileId).toBeNull();
    const second = await buildRelinkPlan(prisma as never);
    expect(second.links.filter((l) => [a.id, b.id].includes(l.projectId))).toHaveLength(0);
  });
});
