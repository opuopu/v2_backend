import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-132 / ADR 0025: a profile belongs to one sales team; a sales person sees only their own team's profiles.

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

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `ST-${tag}-${name}`, fullName: `Sales ${name}`, email: `st-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, s1: U, s2: U, lead1: U, manager: U, dev: U;
const made: { depts: string[]; units: string[]; sources: string[] } = { depts: [], units: [], sources: [] };
let team1: string, team2: string, salesLine: string, opsTeam: string, opsLine: string;
let profile1: string, profile2: string, unclaimed: string;
let project1: string, project2: string, projectU: string;
let issue1: string, issue2: string;
let entry1: string, entry2: string;
let sourceId: string;
const holdShifts: string[] = [];
const order = (n: string) => `ST-${tag}-${n}`;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.depts.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));

beforeAll(async () => {
  [admin, s1, s2, lead1, manager, dev] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('s1'),
    mk('s2'),
    mk('lead1'),
    mk('manager'),
    mk('dev'),
  ]);
  const sales = await dept('SALES');
  const ops = await dept('OPERATION');
  salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  team1 = await unit('Sales team 1', 'TEAM', salesLine);
  team2 = await unit('Sales team 2', 'TEAM', sales);
  opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  opsTeam = await unit('Ops team', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: s1.id, unitId: team1 },
      { userId: s2.id, unitId: team2 },
      { userId: lead1.id, unitId: team1, position: 'HEAD' },
      { userId: manager.id, unitId: salesLine, position: 'HEAD' },
      { userId: dev.id, unitId: opsTeam },
    ],
  });
  invalidateOrgTree();

  const profile = (name: string, salesTeamId: string | null) =>
    prisma.profile.create({ data: { name: `st_${tag}_${name}`, salesTeamId }, select: { id: true } }).then((p) => p.id);
  [profile1, profile2, unclaimed] = await Promise.all([profile('one', team1), profile('two', team2), profile('none', null)]);

  // The project list shows only the current month: use the current tab if there is one, or make one for this run.
  const current = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (current) sourceId = current.id;
  else {
    const year = 2400 + Math.floor(Math.random() * 500);
    sourceId = (
      await prisma.sheetSource.create({
        data: { month: new Date(Date.UTC(year, 0, 1)), spreadsheetId: 'x', tabName: `st ${tag}`, isCurrent: true, createdById: admin.id },
        select: { id: true },
      })
    ).id;
    made.sources.push(sourceId);
  }
  const project = (n: string, profileId: string, client: string) =>
    prisma.project
      .create({
        data: {
          orderNumber: order(n), sourceId, rowHash: n, profileName: `st_${tag}_${n}`, profileId, clientUserId: `${client}-${tag}`,
          deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'),
          valueCents: 1000n, lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  [project1, project2, projectU] = await Promise.all([
    project('p1', profile1, 'client-one'),
    project('p2', profile2, 'client-two'),
    project('pu', unclaimed, 'client-none'),
  ]);
  const issue = (n: string, projectId: string) =>
    prisma.issueEntry
      .create({ data: { orderNumber: order(n), projectId, clientName: `c-${tag}`, summary: `issue ${tag}`, serviceLineId: opsLine, teamId: opsTeam, createdById: admin.id }, select: { id: true } })
      .then((i) => i.id);
  [issue1, issue2] = await Promise.all([issue('p1', project1), issue('p2', project2)]);
  const entry = (n: string, profileId: string) =>
    prisma.updateSheetEntry
      .create({ data: { clientName: `c-${tag}`, orderNumber: order(n), message: '<p>x</p>', updateTo: 'ORDER_PAGE_UPDATE', profileId, createdById: admin.id }, select: { id: true } })
      .then((e) => e.id);
  [entry1, entry2] = await Promise.all([entry('e1', profile1), entry('e2', profile2)]);
  // T-279 / T-334 / ADR 0071: a plain Sales member sees a project only while holding its profile.
  holdShifts.push(await holdProfile(prisma, s1.id, profile1), await holdProfile(prisma, s2.id, profile2));
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `ST-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, ids, holdShifts);
  await prisma.updateSheetEntry.deleteMany({ where: { orderNumber: { startsWith: `ST-${tag}-` } } });
  await prisma.issueEntry.deleteMany({ where: { orderNumber: { startsWith: `ST-${tag}-` } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `ST-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `st_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const orders = (rows: { orderNumber: string }[]) => rows.map((r) => r.orderNumber).filter((o) => o.startsWith(`ST-${tag}-`)).sort();

describe('projects', () => {
  it('a team 1 member sees the team 1 project; a team 2 member gets 404 by direct id', async () => {
    expect((await get(s1, `/projects/${project1}`)).status).toBe(200);
    expect((await get(s2, `/projects/${project1}`)).status).toBe(404);
    expect((await get(s2, `/projects/${project2}`)).status).toBe(200);
    expect((await get(s1, `/projects/${project2}`)).status).toBe(404);
  });

  it('lists and searches only the own team project', async () => {
    expect(orders((await get(s1, `/projects?search=ST-${tag}`)).body.data)).toEqual([order('p1')]);
    expect(orders((await get(s2, `/projects?search=ST-${tag}`)).body.data)).toEqual([order('p2')]);
    expect(orders((await get(lead1, `/projects?search=ST-${tag}`)).body.data)).toEqual([order('p1')]);
  });

  it('the group finder offers only the own team clients and profiles', async () => {
    const clients = (as: U) =>
      get(as, `/projects/find?q=${tag}`).then((r) => r.body.data.options.map((o: { value: string }) => o.value).sort());
    expect(await clients(s1)).toEqual([`client-one-${tag}`]);
    expect(await clients(s2)).toEqual([`client-two-${tag}`]);
    expect((await get(s2, `/projects/find?client=client-one-${tag}`)).body.data.options).toEqual([]);
  });

  it('an unassigned profile is hidden from Sales but seen by Super Admin', async () => {
    expect((await get(s1, `/projects/${projectU}`)).status).toBe(404);
    expect((await get(lead1, `/projects/${projectU}`)).status).toBe(404);
    expect((await get(admin, `/projects/${projectU}`)).status).toBe(200);
  });

  it('a Sales sub-department Manager sees the teams below them only; Operation keeps its team view', async () => {
    expect((await get(manager, `/projects/${project1}`)).status).toBe(200);
    expect((await get(manager, `/projects/${project2}`)).status).toBe(404);
    for (const p of [project1, project2, projectU]) expect((await get(dev, `/projects/${p}`)).status).toBe(200);
  });
});

describe('issues', () => {
  it('a team 2 member gets 404 on the team 1 issue and finds only their own in the list', async () => {
    expect((await get(s1, `/issues/${issue1}`)).status).toBe(200);
    expect((await get(s2, `/issues/${issue1}`)).status).toBe(404);
    expect(orders((await get(s1, `/issues?search=ST-${tag}`)).body.data)).toEqual([order('p1')]);
    expect(orders((await get(s2, `/issues?search=ST-${tag}`)).body.data)).toEqual([order('p2')]);
  });
});

describe('updates (Update Sheet)', () => {
  it('a team 2 member gets 404 on the team 1 update and lists only their own', async () => {
    expect((await get(s1, `/update-sheet/${entry1}`)).status).toBe(200);
    expect((await get(s2, `/update-sheet/${entry1}`)).status).toBe(404);
    expect(orders((await get(s1, `/update-sheet?orderNumber=ST-${tag}`)).body.data)).toEqual([order('e1')]);
    expect(orders((await get(s2, `/update-sheet?orderNumber=ST-${tag}`)).body.data)).toEqual([order('e2')]);
  });

  it('a sales person cannot write an update on another team profile, or see it in the profile list', async () => {
    const res = await request(app)
      .post('/api/v1/update-sheet')
      .set(auth(s2.id))
      .send({ clientName: 'c', orderNumber: order('x'), message: '<p>hello</p>', updateTo: 'ORDER_PAGE_UPDATE', profileId: profile1 });
    expect(res.status).toBe(404);
    const names = (as: U) =>
      get(as, '/profiles').then((r) => r.body.data.map((p: { name: string }) => p.name).filter((n: string) => n.startsWith(`st_${tag}_`)).sort());
    expect(await names(s1)).toEqual([`st_${tag}_one`]);
    expect(await names(s2)).toEqual([`st_${tag}_two`]);
    expect((await names(admin)).length).toBe(3);
  });

  it('ADR 0102: a member who lets go of the profile loses its name, its updates and the right to write one; the Leaders keep them', async () => {
    const names = (as: U) =>
      get(as, '/profiles').then((r) => r.body.data.map((p: { name: string }) => p.name).filter((n: string) => n.startsWith(`st_${tag}_`)));
    const hold = await prisma.profileHold.findFirstOrThrow({ where: { userId: s1.id, profileId: profile1, endedAt: null }, select: { id: true } });
    await prisma.profileHold.update({ where: { id: hold.id }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    try {
      expect(await names(s1)).toEqual([]);
      expect((await get(s1, `/update-sheet/${entry1}`)).status).toBe(404);
      expect(orders((await get(s1, `/update-sheet?orderNumber=ST-${tag}`)).body.data)).toEqual([]);
      const write = await request(app)
        .post('/api/v1/update-sheet')
        .set(auth(s1.id))
        .send({ clientName: 'c', orderNumber: order('y'), message: '<p>hello</p>', updateTo: 'ORDER_PAGE_UPDATE', profileId: profile1 });
      expect(write.status).toBe(404);
      expect((await get(s1, `/profile-stations?teamId=${team1}`)).status).toBe(403);
      expect((await get(s1, `/teams/${team1}/profiles`)).status).toBe(403);
      for (const path of ['/profiles/manage', '/profiles/options', '/profiles/log']) expect((await get(s1, path)).status).toBe(403);
      const { salesSideIds } = await import('../../src/lib/salesTeam');
      expect(await prisma.$transaction((tx) => salesSideIds(tx, profile1))).toEqual([lead1.id]);
      for (const as of [lead1, manager]) {
        expect(await names(as)).toEqual([`st_${tag}_one`]);
        expect((await get(as, `/update-sheet/${entry1}`)).status).toBe(200);
        expect((await get(as, `/profile-stations?teamId=${team1}`)).status).toBe(200);
      }
    } finally {
      await prisma.profileHold.update({ where: { id: hold.id }, data: { endedAt: null, endedReason: null } });
    }
  });
});

describe('moving a profile', () => {
  it('moves the project, issue and update with it, history included', async () => {
    await prisma.profile.update({ where: { id: profile1 }, data: { salesTeamId: team2 } });
    // ADR 0071: the new team's member must hold the moved profile to see its project.
    await prisma.profileHold.deleteMany({ where: { profileId: profile1 } });
    holdShifts.push(await holdProfile(prisma, s2.id, profile1));
    try {
      expect((await get(s1, `/projects/${project1}`)).status).toBe(404);
      expect((await get(s2, `/projects/${project1}`)).status).toBe(200);
      expect((await get(s2, `/issues/${issue1}`)).status).toBe(200);
      expect((await get(s2, `/update-sheet/${entry1}`)).status).toBe(200);
      expect((await get(s1, `/update-sheet/${entry1}`)).status).toBe(404);
    } finally {
      await prisma.profile.update({ where: { id: profile1 }, data: { salesTeamId: team1 } });
    }
  });
});
