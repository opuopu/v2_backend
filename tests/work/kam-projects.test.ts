import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
const { groupSync } = vi.hoisted(() => ({
  groupSync: vi.fn(async (_id: string) => undefined),
}));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: groupSync }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import type { Actor } from '../../src/authz/types';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';
import { syncStatus } from '../../src/modules/Work/work.team';

const tag = randomUUID().slice(0, 8);
/** An issue is raised with at least one file (ADR 0103). */
const shotBy = (u: { id: string }) => ({ key: `ISSUE_ATTACHMENT/${u.id}/${randomUUID()}-shot.png`, name: 'shot.png', contentType: 'image/png', size: 100 });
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

const holdShifts: string[] = [];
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
  holdShifts.push(await holdProfile(prisma, sara.id, p1)); // T-279: Sales members list only held profiles
  holdShifts.push(await holdProfile(prisma, sid.id, p2)); // T-279: Sales members list only held profiles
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
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `KP-${tag}-` } }, [oscar.id, otto.id]);
});

afterAll(async () => {
  await dropHolds(prisma, [sara.id, sid.id], holdShifts);
  const projects = (await prisma.project.findMany({ where: { OR: [{ orderNumber: { startsWith: `KP-${tag}-` } }, { source: { createdById: admin.id } }] }, select: { id: true } })).map((p) => p.id);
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

  it('an Operation manager sees it only under noTeam=1, and writes there until it has a team (ADR 0106)', async () => {
    expect(ids(await get(omar, '/work/projects?tab=WIP'))).toEqual(sorted(pA, pM));
    // Other no-team projects may exist in the database, so the list is narrowed to this file's projects.
    expect(ids(await get(omar, `/work/projects?tab=WIP&noTeam=1&q=KP-${tag}`))).toEqual([pN]);
    expect(ids(await get(omar2, `/work/projects?tab=WIP&noTeam=1&q=KP-${tag}`))).toEqual([pN]);
    expect(ids(await get(omar2, `/work/projects?tab=WIP&q=KP-${tag}`))).toEqual([]);
    const peek = await get(omar, `/work/projects/${pN}?peek=1`);
    expect(peek.status).toBe(200);
    expect(peek.body.data).toMatchObject({ mySide: 'OPERATION', readOnly: false, canChangeTeam: true });
    expect((await post(omar, `/work/projects/${pN}/items`, { kind: 'WORK_UPDATE', body: 'hello there' })).status).toBe(200);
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

    // ADR 0065: on the Operation side only a Manager above the team; the Team Lead no longer.
    expect((await get(omar, `/work/projects/${pA}?peek=1`)).body.data).toMatchObject({ canChangeTeam: true, project: { amountMissing: false, noTeam: false } });
    expect((await get(olive, `/work/projects/${pA}?peek=1`)).body.data.canChangeTeam).toBe(false);
    expect((await get(sara, `/work/projects/${pA}?peek=1`)).body.data.canChangeTeam).toBe(true);
    expect((await get(oscar, `/work/projects/${pA}?peek=1`)).body.data.canChangeTeam).toBe(false);
    expect((await get(viewer, `/work/projects/${pA}?peek=1`)).body.data.canChangeTeam).toBe(false);

    await post(sara, `/work/projects/${pM}/items`, { kind: 'CLIENT_MESSAGE', body: 'please check' });
    const queue = (await get(oscar, '/work/queue')).body.data as { project: Record<string, unknown> }[];
    expect(queue.find((i) => i.project.id === pM)?.project).toMatchObject({ amountMissing: true, noTeam: false, name: expect.any(String) });

    expect((await post(sara, `/work/projects/${pM}/issues`, { reason: 'CLIENT_UNHAPPY', attachments: [shotBy(sara)] })).status).toBe(200);
    const issues = (await get(sara, '/work/issues?filter=open')).body.data.items as { project: Record<string, unknown> }[];
    expect(issues.find((i) => i.project.id === pM)?.project).toMatchObject({ noTeam: false, amountMissing: true, name: expect.any(String) });

    const at = new Date(Date.now() + 600 * 60_000).toISOString();
    expect((await post(sara, `/work/projects/${pN}/meetings`, { scheduledAt: at })).status).toBe(200);
    const meetings = (await get(sara, '/work/meetings?when=upcoming')).body.data.items as { project: Record<string, unknown> }[];
    expect(meetings.find((m) => m.project.id === pN)?.project).toMatchObject({ noTeam: true, amountMissing: true, name: expect.any(String) });
    // ADR 0106: until it has a team, its meetings are the Operation Manager's.
    const omarMeetings = (await get(omar, '/work/meetings?when=upcoming')).body.data.items as { project: { id: string } }[];
    expect(omarMeetings.some((m) => m.project.id === pN)).toBe(true);
  });
});

describe('change team', () => {
  const teamOf = async (id: string) => (await prisma.project.findUniqueOrThrow({ where: { id }, select: { teamId: true } })).teamId;

  it('refuses Viewer, an Operation member, the team own Lead, a leader of another team, a Sales user of another team and a manager outside', async () => {
    const pT = await project(o1, p1, BigInt(100));
    await linkOpsMembers(prisma, { id: pT }, [oscar.id]);
    for (const u of [viewer, oscar, odin, sid, omar2]) {
      const res = await patchTeam(u, pT, o2);
      expect([403, 404]).toContain(res.status);
    }
    expect((await patchTeam(viewer, pT, o2)).status).toBe(403);
    expect((await patchTeam(oscar, pT, o2)).status).toBe(403);
    // ADR 0065: the current team's own Lead may not move it.
    expect((await patchTeam(olive, pT, o2)).status).toBe(403);
    expect((await patchTeam(odin, pT, o2)).status).toBe(404);
    expect(await teamOf(pT)).toBe(o1);
    // A Viewer cannot change a project with no team either.
    expect((await patchTeam(viewer, pN, o1)).status).toBe(403);
  });

  it('the Operation Manager moves it: event, notification, chat group, service line and Delivered By', async () => {
    const pT = await project(o1, p1, BigInt(100));
    groupSync.mockClear();
    const res = await patchTeam(omar, pT, o2);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ teamId: o2, teamName: `Ops two ${tag}` });
    const p = await prisma.project.findUniqueOrThrow({ where: { id: pT }, select: { teamId: true, serviceLineId: true, deliveredBy: true, name: true } });
    expect(p).toMatchObject({ teamId: o2, serviceLineId: opsLine, deliveredBy: `Ops two ${tag}` });
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: pT, type: 'TEAM_CHANGED' } });
    expect(ev.actorId).toBe(omar.id);
    expect(ev.meta).toMatchObject({ fromTeamId: o1, toTeamId: o2 });
    const notes = await prisma.notification.findMany({ where: { type: 'PROJECT_TEAM_CHANGED', recipientId: { in: [otto.id, odin.id, omar.id] } } });
    const forThis = notes.filter((n) => (n.payload as { projectId?: string }).projectId === pT);
    // T-281: with no assignee only the new team's Lead (and the away backup) hear it; the line Head (a Manager) gets escalations only.
    expect(forThis.map((n) => n.recipientId).sort()).toEqual(sorted(odin.id));
    expect((forThis[0].payload as { message: string }).message).toBe(`New project assigned: ${p.name}`);
    expect(groupSync).toHaveBeenCalledWith(pT);
  });

  it('only the order changes thread and waits unassigned for the new Lead; a delivered order stays with its team (ADR 0106)', async () => {
    const pT = await project(o1, p1, BigInt(100));
    const open = await prisma.order.create({ data: { projectId: pT, orderKey: `KP-${tag}-open`, kamStatus: 'WIP', opsStage: 'IN_PROGRESS', deliveredBy: `Ops one ${tag}`, deliveredByTeamId: o1, assigneeId: oscar.id, assignedAt: new Date() } });
    const done = await prisma.order.create({ data: { projectId: pT, orderKey: `KP-${tag}-done`, kamStatus: 'DELIVERED', opsStage: 'DELIVERED', deliveredBy: `Ops one ${tag}`, deliveredByTeamId: o1, assigneeId: oscar.id, assignedAt: new Date() } });
    await prisma.project.update({ where: { id: pT }, data: { currentOrderId: open.id } });
    const res = await patchTeam(omar, pT, o2);
    expect(res.status).toBe(200);
    expect(res.body.data.projectId).not.toBe(pT);
    expect(await teamOf(pT)).toBe(o1);
    expect(await teamOf(res.body.data.projectId)).toBe(o2);
    expect(await prisma.order.findUniqueOrThrow({ where: { id: open.id }, select: { deliveredByTeamId: true, deliveredBy: true, assigneeId: true, assignedAt: true, opsStage: true } })).toEqual({
      deliveredByTeamId: o2, deliveredBy: `Ops two ${tag}`, assigneeId: null, assignedAt: null, opsStage: 'IN_PROGRESS',
    });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: done.id }, select: { deliveredByTeamId: true, assigneeId: true } })).toEqual({ deliveredByTeamId: o1, assigneeId: oscar.id });
    const audit = await prisma.auditLog.findFirst({ where: { entity: 'ORDER', entityId: open.id, actorId: omar.id } });
    expect(audit?.changes).toMatchObject({ deliveredByTeamId: { from: o1, to: o2 }, assigneeId: { from: oscar.id, to: null } });
    // The new team's Lead finds it in New / Unassigned on their desk.
    const desk = await request(app).get('/api/v1/work/ops-desk').set(auth(odin.id));
    expect(desk.status).toBe(200);
    expect(JSON.stringify(desk.body.data.newOrders)).toContain(open.id);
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
  // ADR 0058 §4.1: no manual full sync any more; a project fills its blanks through /kam-fill (tests/work/kam-fill.test.ts).
  it('the manual full sync and the per-project refresh are gone', async () => {
    expect((await post(sara, '/work/sync')).status).toBe(404);
    expect((await post(sara, `/work/projects/${pA}/refresh`)).status).toBe(404);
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
