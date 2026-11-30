import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-170 / ADR 0035: change team, manual refresh with its limit, no-team visibility, filters, sync status.
// Real database; the sync run itself is a stub so no test touches the registered KAM sheet.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
const { groupSync, runKamSync } = vi.hoisted(() => ({
  groupSync: vi.fn(async (_id: string) => undefined),
  runKamSync: vi.fn(),
}));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: groupSync }));
vi.mock('../../src/modules/Sync/kam.sync', () => ({ runKamSync }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import type { Actor } from '../../src/authz/types';
import { prisma } from '../../src/lib/prisma';
import { manualSyncKey, manualSyncStore, syncStatus } from '../../src/modules/Work/work.team';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `KP-${tag}-${name}`, fullName: name, email: `kp-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const patchTeam = (as: U, projectId: string, teamId: string) =>
  request(app).patch(`/api/v1/work/projects/${projectId}/team`).set(auth(as.id)).send({ teamId });
const ids = (res: { body: { data: { id: string }[] } }) => res.body.data.map((r) => r.id).sort();
const sorted = (...xs: string[]) => [...xs].sort();

let omar: U, omar2: U, olive: U, oscar: U, odin: U, otto: U, sara: U, sid: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let opsLine = '', o1 = '', o2 = '', loose = '', s1 = '', p1 = '', p2 = '', sourceId = '';
let pA = '', pN = '', pM = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};
let seq = 0;
const project = (teamId: string | null, profileId: string, totalValueCents: bigint | null) => {
  const n = ++seq;
  return prisma.project
    .create({
      data: {
        orderNumber: `KP-${tag}-${n}`, projectKey: `kp-${tag}-${n}|prof`, name: `KP-${tag}-${n} | Prof | ${totalValueCents === null ? '$ —' : '$5,000'}`,
        totalValueCents, sourceId, rowHash: String(n), profileName: `kp_${tag}`, profileId, clientUserId: `KP-${tag}-${n}`,
        deliveredBy: teamId ? 'x' : null, teamId, serviceLineId: teamId ? opsLine : null, status: 'WIP', lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
    .then((p) => p.id);
};

beforeAll(async () => {
  [omar, omar2, olive, oscar, odin, otto, sara, sid, admin, viewer] = await Promise.all([
    mk('Omar'), mk('Omar2'), mk('Olive'), mk('Oscar'), mk('Odin'), mk('Otto'), mk('Sara'), mk('Sid'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const opsLine2 = await unit('Ops line two', 'SERVICE_LINE', ops);
  o1 = await unit('Ops one', 'TEAM', opsLine);
  o2 = await unit('Ops two', 'TEAM', opsLine);
  await unit('Ops far', 'TEAM', opsLine2);
  loose = await unit('Ops loose', 'TEAM', ops);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  s1 = await unit('Sales one', 'TEAM', salesLine);
  const s2 = await unit('Sales two', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: omar.id, unitId: opsLine, position: 'HEAD' },
      { userId: omar2.id, unitId: opsLine2, position: 'DEPUTY' },
      { userId: olive.id, unitId: o1, position: 'HEAD' },
      { userId: oscar.id, unitId: o1 },
      { userId: odin.id, unitId: o2, position: 'HEAD' },
      { userId: otto.id, unitId: o2 },
      { userId: sara.id, unitId: s1 },
      { userId: sid.id, unitId: s2 },
    ],
  });
  invalidateOrgTree();
  p1 = (await prisma.profile.create({ data: { name: `kp_${tag}`, salesTeamId: s1 }, select: { id: true } })).id;
  p2 = (await prisma.profile.create({ data: { name: `kp_${tag}_two`, salesTeamId: s2 }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `kp ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  pA = await project(o1, p1, BigInt(500000));
  pN = await project(null, p1, null);
  pM = await project(o1, p1, null);
});

afterAll(async () => {
  const projects = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `KP-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `KP-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.issueActivity.deleteMany({ where: { issue: { projectId: { in: projects } } } });
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { id: { in: [p1, p2] } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.syncRun.deleteMany({ where: { message: { startsWith: `kp-${tag}` } } });
  for (const u of userIds) await manualSyncStore.reset(manualSyncKey(u));
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('no-team visibility', () => {
  it('Operation members and leaders never see a project with no team', async () => {
    for (const u of [oscar, olive]) {
      expect(ids(await get(u, '/work/projects?tab=WIP'))).toEqual(sorted(pA, pM));
      expect(ids(await get(u, '/work/projects?tab=WIP&noTeam=1'))).toEqual([]);
      expect((await get(u, `/work/projects/${pN}?peek=1`)).status).toBe(404);
    }
  });

  it('an Operation manager sees it only under noTeam=1, read-only', async () => {
    expect(ids(await get(omar, '/work/projects?tab=WIP'))).toEqual(sorted(pA, pM));
    // Other no-team projects may exist in the database, so the list is narrowed to this file's projects.
    expect(ids(await get(omar, `/work/projects?tab=WIP&noTeam=1&q=KP-${tag}`))).toEqual([pN]);
    expect(ids(await get(omar2, `/work/projects?tab=WIP&noTeam=1&q=KP-${tag}`))).toEqual([pN]);
    expect(ids(await get(omar2, `/work/projects?tab=WIP&q=KP-${tag}`))).toEqual([]);
    const peek = await get(omar, `/work/projects/${pN}?peek=1`);
    expect(peek.status).toBe(200);
    expect(peek.body.data).toMatchObject({ mySide: null, readOnly: true, canChangeTeam: true });
    expect((await post(omar, `/work/projects/${pN}/items`, { kind: 'WORK_UPDATE', body: 'hello there' })).status).not.toBe(200);
  });

  it('Sales, Super Admin and Viewer see it as before', async () => {
    expect(ids(await get(sara, '/work/projects?tab=WIP'))).toEqual(sorted(pA, pN, pM));
    expect(ids(await get(sara, '/work/projects?tab=WIP&noTeam=1'))).toEqual([pN]);
    for (const u of [admin, viewer]) {
      expect(ids(await get(u, `/work/projects?tab=WIP&profileIds=${p1}`))).toEqual(sorted(pA, pN, pM));
      expect((await get(u, `/work/projects/${pN}?peek=1`)).status).toBe(200);
    }
    // Sales can still post on it; the item waits for the team.
    expect((await post(sara, `/work/projects/${pN}/items`, { kind: 'CLIENT_MESSAGE', body: 'client says hi' })).status).toBe(200);
  });
});

describe('filters and row fields', () => {
  it('missingAmount=1 keeps projects with no Total Project Value', async () => {
    expect(ids(await get(sara, '/work/projects?tab=WIP&missingAmount=1'))).toEqual(sorted(pN, pM));
    expect(ids(await get(oscar, '/work/projects?tab=WIP&missingAmount=1'))).toEqual([pM]);
    expect(ids(await get(admin, `/work/projects?tab=WIP&profileIds=${p1}&missingAmount=1&noTeam=1`))).toEqual([pN]);
  });

  it('list, peek, queue, issue and meeting rows carry name, amountMissing and noTeam', async () => {
    const rows = (await get(sara, '/work/projects?tab=WIP')).body.data as Record<string, unknown>[];
    expect(rows.find((r) => r.id === pN)).toMatchObject({ name: expect.stringContaining('$ —'), amountMissing: true, noTeam: true, operationTeamId: null });
    expect(rows.find((r) => r.id === pA)).toMatchObject({ name: expect.stringContaining('$5,000'), amountMissing: false, noTeam: false, operationTeamId: o1 });

    expect((await get(olive, `/work/projects/${pA}?peek=1`)).body.data).toMatchObject({ canChangeTeam: true, project: { amountMissing: false, noTeam: false } });
    expect((await get(oscar, `/work/projects/${pA}?peek=1`)).body.data.canChangeTeam).toBe(false);
    expect((await get(viewer, `/work/projects/${pA}?peek=1`)).body.data.canChangeTeam).toBe(false);

    await post(sara, `/work/projects/${pM}/items`, { kind: 'CLIENT_MESSAGE', body: 'please check' });
    const queue = (await get(oscar, '/work/queue')).body.data as { project: Record<string, unknown> }[];
    expect(queue.find((i) => i.project.id === pM)?.project).toMatchObject({ amountMissing: true, noTeam: false, name: expect.any(String) });

    expect((await post(sara, `/work/projects/${pM}/issues`, { reason: 'CLIENT_UNHAPPY' })).status).toBe(200);
    const issues = (await get(sara, '/work/issues?filter=open')).body.data.items as { project: Record<string, unknown> }[];
    expect(issues.find((i) => i.project.id === pM)?.project).toMatchObject({ noTeam: false, amountMissing: true, name: expect.any(String) });

    const at = new Date(Date.now() + 600 * 60_000).toISOString();
    expect((await post(sara, `/work/projects/${pN}/meetings`, { scheduledAt: at })).status).toBe(200);
    const meetings = (await get(sara, '/work/meetings?when=upcoming')).body.data.items as { project: Record<string, unknown> }[];
    expect(meetings.find((m) => m.project.id === pN)?.project).toMatchObject({ noTeam: true, amountMissing: true, name: expect.any(String) });
    // The Operation manager's meetings page leaves the no-team project out.
    const omarMeetings = (await get(omar, '/work/meetings?when=upcoming')).body.data.items as { project: { id: string } }[];
    expect(omarMeetings.some((m) => m.project.id === pN)).toBe(false);
  });
});

describe('change team', () => {
  const teamOf = async (id: string) => (await prisma.project.findUniqueOrThrow({ where: { id }, select: { teamId: true } })).teamId;

  it('refuses Viewer, an Operation member, a leader of another team, a Sales user of another team and a manager outside', async () => {
    const pT = await project(o1, p1, BigInt(100));
    for (const u of [viewer, oscar, odin, sid, omar2]) {
      const res = await patchTeam(u, pT, o2);
      expect([403, 404]).toContain(res.status);
    }
    expect((await patchTeam(viewer, pT, o2)).status).toBe(403);
    expect((await patchTeam(oscar, pT, o2)).status).toBe(403);
    expect((await patchTeam(odin, pT, o2)).status).toBe(404);
    expect(await teamOf(pT)).toBe(o1);
    // A Viewer cannot change a project with no team either.
    expect((await patchTeam(viewer, pN, o1)).status).toBe(403);
  });

  it('the current team leader moves it: event, notification, chat group, service line and Delivered By', async () => {
    const pT = await project(o1, p1, BigInt(100));
    groupSync.mockClear();
    const res = await patchTeam(olive, pT, o2);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ teamId: o2, teamName: `Ops two ${tag}` });
    const p = await prisma.project.findUniqueOrThrow({ where: { id: pT }, select: { teamId: true, serviceLineId: true, deliveredBy: true, name: true } });
    expect(p).toMatchObject({ teamId: o2, serviceLineId: opsLine, deliveredBy: `Ops two ${tag}` });
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: pT, type: 'TEAM_CHANGED' } });
    expect(ev.actorId).toBe(olive.id);
    expect(ev.meta).toMatchObject({ fromTeamId: o1, toTeamId: o2 });
    const notes = await prisma.notification.findMany({ where: { type: 'PROJECT_TEAM_CHANGED', recipientId: { in: [otto.id, odin.id, omar.id] } } });
    const forThis = notes.filter((n) => (n.payload as { projectId?: string }).projectId === pT);
    expect(forThis.map((n) => n.recipientId).sort()).toEqual(sorted(otto.id, odin.id, omar.id));
    expect((forThis[0].payload as { message: string }).message).toBe(`New project assigned: ${p.name}`);
    expect(groupSync).toHaveBeenCalledWith(pT);
  });

  it('a manager of the current team, a Sales user of the project and Super Admin may move it', async () => {
    const pT = await project(o1, p1, BigInt(100));
    expect((await patchTeam(omar, pT, o2)).status).toBe(200);
    expect((await patchTeam(sara, pT, o1)).status).toBe(200);
    expect((await patchTeam(admin, pT, o2)).status).toBe(200);
    expect(await teamOf(pT)).toBe(o2);
    expect(await prisma.workEvent.count({ where: { projectId: pT, type: 'TEAM_CHANGED' } })).toBe(3);
  });

  it('an Operation manager may place a project that has no team, even outside their line', async () => {
    const pX = await project(null, p1, null);
    expect((await patchTeam(oscar, pX, o1)).status).toBe(404);
    const res = await patchTeam(omar2, pX, o1);
    expect(res.status).toBe(200);
    // Placed in a team outside omar2's line, so the reply carries no project view.
    expect(res.body.data).toMatchObject({ teamId: o1, project: null });
    expect(await teamOf(pX)).toBe(o1);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: pX, type: 'TEAM_CHANGED' } });
    expect(ev.meta).toMatchObject({ fromTeamId: null, toTeamId: o1 });
    // Once it has a team, the manager of another line may no longer change it.
    expect((await patchTeam(omar2, pX, o2)).status).toBe(404);
  });

  it('the target must be an Operation team with a service line, and different from the current one', async () => {
    const pT = await project(o1, p1, BigInt(100));
    expect((await patchTeam(admin, pT, s1)).status).toBe(400);
    expect((await patchTeam(admin, pT, loose)).status).toBe(400);
    expect((await patchTeam(admin, pT, opsLine)).status).toBe(400);
    expect((await patchTeam(admin, pT, randomUUID())).status).toBe(400);
    expect((await patchTeam(admin, pT, o1)).status).toBe(400);
    expect((await request(app).patch(`/api/v1/work/projects/${pT}/team`).set(auth(admin.id)).send({ teamId: 'nope' })).status).toBe(400);
    expect(await teamOf(pT)).toBe(o1);
  });

  it('team choices list Operation teams under a service line only', async () => {
    const res = await get(oscar, '/work/team-choices');
    const choice = res.body.data as { id: string }[];
    expect(choice.map((c) => c.id)).toEqual(expect.arrayContaining([o1, o2]));
    expect(choice.some((c) => c.id === loose || c.id === s1)).toBe(false);
  });
});

describe('refresh', () => {
  const done = { status: 'done', ok: true, created: 2, filled: 1, rowsRead: 9, errors: 0, message: null };

  beforeEach(async () => {
    runKamSync.mockReset();
    for (const u of [sara, oscar, olive, viewer]) await manualSyncStore.reset(manualSyncKey(u.id));
  });

  it('runs one sync and limits each user to one manual sync per 30 seconds across both endpoints', async () => {
    runKamSync.mockResolvedValue(done);
    const first = await post(sara, '/work/sync');
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ ok: true, created: 2, filled: 1, rowsRead: 9, errors: 0, message: null });
    expect(runKamSync).toHaveBeenCalledWith(expect.anything(), { trigger: 'MANUAL', userId: sara.id });

    const again = await post(sara, `/work/projects/${pA}/refresh`);
    expect(again.status).toBe(429);
    expect(again.body.message).toMatch(/wait (\d+) seconds/);
    const secs = Number(/wait (\d+) seconds/.exec(again.body.message)![1]);
    expect(secs).toBeGreaterThan(0);
    expect(secs).toBeLessThanOrEqual(30);
    expect((await post(sara, '/work/sync')).status).toBe(429);
    expect(runKamSync).toHaveBeenCalledTimes(1);

    // Another user is not limited by Sara.
    expect((await post(oscar, '/work/sync')).status).toBe(200);
  });

  it('a project refresh returns the project after the sync', async () => {
    runKamSync.mockResolvedValue(done);
    const res = await post(olive, `/work/projects/${pA}/refresh`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: true, project: { project: { id: pA } } });
    expect(runKamSync).toHaveBeenCalledWith(expect.anything(), { trigger: 'PROJECT', userId: olive.id });
  });

  it('an unreachable sheet or a crash answers 200 with ok false', async () => {
    runKamSync.mockResolvedValue({ status: 'failed', ok: false, created: 0, filled: 0, rowsRead: 0, errors: 0, message: 'secret detail 403' });
    const res = await post(sara, `/work/projects/${pA}/refresh`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: false, message: "Couldn't reach the KAM sheet. Showing saved data.", project: { project: { id: pA } } });
    expect(JSON.stringify(res.body)).not.toContain('secret detail');

    runKamSync.mockRejectedValue(new Error('boom'));
    const crash = await post(oscar, '/work/sync');
    expect(crash.status).toBe(200);
    expect(crash.body.data.ok).toBe(false);
  });

  it('Viewers cannot refresh; a project outside scope is not found', async () => {
    expect((await post(viewer, '/work/sync')).status).toBe(403);
    expect((await post(oscar, `/work/projects/${pN}/refresh`)).status).toBe(404);
    expect(runKamSync).not.toHaveBeenCalled();
  });
});

describe('sync status and log', () => {
  const actorOf = (id: string, systemRole: Actor['systemRole']): Actor => ({
    id, systemRole, accountStatus: 'ACTIVE', deleted: false, memberships: [], toolPermissions: [], isComplaintManager: false,
  });
  // Far in the future, so other tests' runs never fall between these.
  const base = Date.UTC(2990 + Math.floor(Math.random() * 9), Math.floor(Math.random() * 12), 1);
  const at = (min: number) => new Date(base + min * 60_000);
  const runAt = (min: number, ok: boolean) =>
    prisma.syncRun.create({ data: { startedAt: at(min), finishedAt: new Date(at(min).getTime() + 1000), ok, message: `kp-${tag}` } });

  it('failingSince shows for Super Admin only when the runs since the last success failed for over 10 minutes', async () => {
    await runAt(0, true);
    await runAt(2, false);
    await runAt(4, false);
    const sa = actorOf(admin.id, 'SUPER_ADMIN');
    const short = await syncStatus(sa, at(11));
    expect(short).toEqual({ lastSuccessAt: new Date(at(0).getTime() + 1000), failingSince: null });
    const long = await syncStatus(sa, at(13));
    expect(long.failingSince).toEqual(at(2));
    for (const role of ['USER', 'VIEWER'] as const) expect((await syncStatus(actorOf(sara.id, role), at(13))).failingSince).toBeNull();

    // A success clears it.
    await runAt(14, true);
    expect((await syncStatus(sa, at(30))).failingSince).toBeNull();
  });

  it('GET /work/sync-status answers everyone; GET /sync/runs is Super Admin only and paginated', async () => {
    const status = await get(sara, '/work/sync-status');
    expect(status.status).toBe(200);
    expect(status.body.data).toHaveProperty('lastSuccessAt');
    expect(status.body.data.failingSince).toBeNull();

    for (const u of [sara, viewer, omar]) expect((await get(u, '/sync/runs')).status).toBe(403);
    const runs = await get(admin, '/sync/runs?page=1&limit=2');
    expect(runs.status).toBe(200);
    expect(runs.body.data.length).toBeLessThanOrEqual(2);
    expect(runs.body.meta).toMatchObject({ page: 1, limit: 2 });
    expect(runs.body.meta.total).toBeGreaterThanOrEqual(4);
  });
});
