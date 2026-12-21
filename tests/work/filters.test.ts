import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-167 / ADR 0034: manager view, GET /work/me teams and profiles, teamIds and profileIds filters.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
/** An issue is raised with at least one file (ADR 0103). */
const shotBy = (u: { id: string }) => ({ key: `ISSUE_ATTACHMENT/${u.id}/${randomUUID()}-shot.png`, name: 'shot.png', contentType: 'image/png', size: 100 });
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WF-${tag}-${name}`, fullName: name, email: `wf-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

let omar: U, olive: U, oscar: U, sam: U, sara: U, sol: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
const holdShifts: string[] = [];
let o1 = '', o2 = '', ox = '', s1 = '', s2 = '', s3 = '', p1 = '', p2 = '', p3 = '';
let pr1 = '', pr2 = '', pr3 = '';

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
const rowIds = (res: { body: { data: unknown } }, pick: (r: any) => string): string[] => (res.body.data as any[]).map(pick).sort(); // eslint-disable-line @typescript-eslint/no-explicit-any
const projIds = (res: { body: { data: unknown } }) => rowIds(res, (r) => r.id);
const queueProjects = (res: { body: { data: unknown } }) => [...new Set(rowIds(res, (r) => r.project.id))];
const pageProjects = (res: { body: { data: { items: { project: { id: string } }[] } } }) => res.body.data.items.map((i) => i.project.id).sort();
const sorted = (...ids: string[]) => [...ids].sort();

beforeAll(async () => {
  [omar, olive, oscar, sam, sara, sol, admin, viewer] = await Promise.all([
    mk('Omar'), mk('Olive'), mk('Oscar'), mk('Sam'), mk('Sara'), mk('Sol'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const opsLine2 = await unit('Ops line two', 'SERVICE_LINE', ops);
  o1 = await unit('Ops team one', 'TEAM', opsLine);
  o2 = await unit('Ops team two', 'TEAM', opsLine);
  ox = await unit('Ops team outside', 'TEAM', opsLine2);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const salesLine2 = await unit('Sales line two', 'SERVICE_LINE', sales);
  s1 = await unit('Sales team one', 'TEAM', salesLine);
  s2 = await unit('Sales team two', 'TEAM', salesLine);
  s3 = await unit('Sales team outside', 'TEAM', salesLine2);
  await prisma.membership.createMany({
    data: [
      { userId: omar.id, unitId: opsLine, position: 'HEAD' },
      { userId: olive.id, unitId: o1, position: 'HEAD' },
      { userId: oscar.id, unitId: o1 },
      { userId: sam.id, unitId: salesLine, position: 'HEAD' },
      { userId: sara.id, unitId: s1 },
      { userId: sol.id, unitId: s1, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profile = async (suffix: string, salesTeamId: string) =>
    (await prisma.profile.create({ data: { name: `wf_${tag}_${suffix}`, salesTeamId }, select: { id: true } })).id;
  p1 = await profile('p1', s1);
  p2 = await profile('p2', s2);
  p3 = await profile('p3', s3);
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wf ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  const project = (n: string, teamId: string, profileId: string, profileName: string) =>
    prisma.project
      .create({
        data: {
          orderNumber: `WF-${tag}-${n}`, sourceId, rowHash: n, profileName, profileId, clientUserId: `Client ${n} ${tag}`,
          deliveredBy: 'x', teamId, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  pr1 = await project('one', o1, p1, `wf_${tag}_p1`);
  pr2 = await project('two', o2, p2, `wf_${tag}_p2`);
  pr3 = await project('out', ox, p3, `wf_${tag}_p3`);

  // T-334 / ADR 0071: a plain Sales member posts only while holding the profile, so Sara holds p1.
  holdShifts.push(await holdProfile(prisma, sara.id, p1));
  // Sales to Operation: two on pr1, one on pr2. Operation to Sales: one on pr1, one on pr2.
  await post(sara, `/projects/${pr1}/items`, { kind: 'CLIENT_MESSAGE', body: 'msg a' });
  await post(sol, `/projects/${pr1}/items`, { kind: 'CLIENT_MESSAGE', body: 'msg b' });
  await post(sam, `/projects/${pr2}/items`, { kind: 'CLIENT_MESSAGE', body: 'msg c' });
  await post(oscar, `/projects/${pr1}/items`, { kind: 'WORK_UPDATE', body: 'update d' });
  await post(omar, `/projects/${pr2}/items`, { kind: 'WORK_UPDATE', body: 'update e' });
  // Issues and meetings on pr1 and pr2.
  await post(sam, `/projects/${pr1}/issues`, { reason: 'CLIENT_UNHAPPY', attachments: [shotBy(sam)] });
  await post(sam, `/projects/${pr2}/issues`, { reason: 'CLIENT_UNHAPPY', attachments: [shotBy(sam)] });
  await post(sam, `/projects/${pr1}/meetings`, { scheduledAt: inMinutes(600) });
  await post(sam, `/projects/${pr2}/meetings`, { scheduledAt: inMinutes(700) });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WF-${tag}-` } }, [oscar.id]);
});

afterAll(async () => {
  const projectIds = [pr1, pr2, pr3].filter(Boolean);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.issueActivity.deleteMany({ where: { issue: { projectId: { in: projectIds } } } });
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WF-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wf_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('manager scope and /work/me', () => {
  it('an Operation manager sees every team below the line and nothing outside', async () => {
    expect(projIds(await get(omar, '/projects?tab=WIP'))).toEqual(sorted(pr1, pr2));
    expect(queueProjects(await get(omar, '/queue'))).toEqual(sorted(pr1, pr2));
    expect((await get(omar, `/projects/${pr3}`)).status).toBe(404);
  });

  it('returns isManager, the teams below the managed line and their open project counts (ADR 0056)', async () => {
    const me = (await get(omar, '/me')).body.data;
    expect(me.isManager).toBe(true);
    expect(me.profiles).toEqual([]);
    expect(me.teams).toEqual([
      { id: o1, name: `Ops team one ${tag}`, side: 'OPERATION', waiting: 1 },
      { id: o2, name: `Ops team two ${tag}`, side: 'OPERATION', waiting: 1 },
    ]);
  });

  it('a Sales manager gets Sales teams (open projects) and the profiles of those teams', async () => {
    const me = (await get(sam, '/me')).body.data;
    expect(me.isManager).toBe(true);
    expect(me.teams).toEqual([
      { id: s1, name: `Sales team one ${tag}`, side: 'SALES', waiting: 1 },
      { id: s2, name: `Sales team two ${tag}`, side: 'SALES', waiting: 1 },
    ]);
    expect(me.profiles).toEqual([
      { id: p1, name: `wf_${tag}_p1`, teamId: s1, waiting: 1 },
      { id: p2, name: `wf_${tag}_p2`, teamId: s2, waiting: 1 },
    ]);
  });

  it('members and leaders get no teams; a Sales member still gets profiles; Operation gets none', async () => {
    for (const u of [oscar, olive, sara, sol]) {
      const me = (await get(u, '/me')).body.data;
      expect(me.teams).toEqual([]);
      expect(me.isManager).toBe(false);
    }
    expect((await get(oscar, '/me')).body.data.profiles).toEqual([]);
    expect((await get(olive, '/me')).body.data.profiles).toEqual([]);
    expect((await get(sara, '/me')).body.data.profiles.map((p: { id: string }) => p.id)).toEqual([p1]);
  });

  it('ADR 0102: a Sales member gets only held profiles in /me; their Leader keeps the whole team', async () => {
    const extra = (await prisma.profile.create({ data: { name: `wf_${tag}_nothold`, salesTeamId: s1 }, select: { id: true } })).id;
    const mine = await get(sara, '/me');
    expect(mine.body.data.profiles.map((p: { id: string }) => p.id)).toEqual([p1]);
    expect(JSON.stringify(mine.body)).not.toContain(`wf_${tag}_nothold`);
    expect((await get(sol, '/me')).body.data.profiles.map((p: { id: string }) => p.id).sort()).toEqual([p1, extra].sort());
    await prisma.profile.delete({ where: { id: extra } });
  });

  it('Super Admin and Viewer get every team, with both sides', async () => {
    for (const u of [admin, viewer]) {
      const me = (await get(u, '/me')).body.data;
      expect(me.isManager).toBe(false);
      const ids = me.teams.map((t: { id: string }) => t.id);
      expect(ids).toEqual(expect.arrayContaining([o1, o2, ox, s1, s2, s3]));
      expect(me.teams.find((t: { id: string }) => t.id === s3).side).toBe('SALES');
      expect(me.teams.find((t: { id: string }) => t.id === ox).side).toBe('OPERATION');
    }
  });
});

describe('teamIds and profileIds', () => {
  it('teamIds narrow the queue and project list, by Operation team or by Sales team', async () => {
    expect(queueProjects(await get(omar, `/queue?teamIds=${o1}`))).toEqual([pr1]);
    expect(projIds(await get(omar, `/projects?tab=WIP&teamIds=${o2}`))).toEqual([pr2]);
    expect(projIds(await get(omar, `/projects?tab=WIP&teamIds=${o1},${o2}`))).toEqual(sorted(pr1, pr2));
    expect(projIds(await get(sam, `/projects?tab=WIP&teamIds=${s2}`))).toEqual([pr2]);
  });

  it('profileIds narrow for Sales users, and combine with teamIds', async () => {
    expect(projIds(await get(sam, `/projects?tab=WIP&profileIds=${p1}`))).toEqual([pr1]);
    expect(queueProjects(await get(sam, `/queue?profileIds=${p2}`))).toEqual([pr2]);
    expect(projIds(await get(sam, `/projects?tab=WIP&profileIds=${p1}&teamIds=${s2}`))).toEqual([]);
  });

  it('issues and meetings, and their counts, follow the filters', async () => {
    const all = (await get(sam, '/issues?filter=open')).body.data;
    expect(all.counts.open).toBe(2);
    const one = (await get(sam, `/issues?filter=open&teamIds=${s1}`)).body.data;
    expect(one.counts.open).toBe(1);
    expect(pageProjects({ body: { data: one } })).toEqual([pr1]);
    expect(one.items[0].project).toMatchObject({ operationTeam: `Ops team one ${tag}`, salesTeam: `Sales team one ${tag}` });
    const byProfile = (await get(sam, `/issues?filter=open&profileIds=${p2}`)).body.data;
    expect(byProfile.counts.open).toBe(1);

    const mAll = (await get(omar, '/meetings?when=upcoming')).body.data;
    expect(mAll.counts.upcoming).toBe(2);
    const mOne = (await get(omar, `/meetings?when=upcoming&teamIds=${o2}`)).body.data;
    expect(mOne.counts.upcoming).toBe(1);
    expect(pageProjects({ body: { data: mOne } })).toEqual([pr2]);
    expect(mOne.items[0].project).toMatchObject({ operationTeam: `Ops team two ${tag}`, salesTeam: `Sales team two ${tag}` });
    expect((await get(sam, `/meetings?when=upcoming&profileIds=${p1}`)).body.data.counts.upcoming).toBe(1);
  });

  it('IDs outside the caller scope are ignored, so the filter falls back to All', async () => {
    expect(projIds(await get(omar, `/projects?tab=WIP&teamIds=${ox}`))).toEqual(sorted(pr1, pr2));
    expect(projIds(await get(omar, `/projects?tab=WIP&teamIds=${ox},${o1}`))).toEqual([pr1]);
    expect(projIds(await get(sam, `/projects?tab=WIP&profileIds=${p3}`))).toEqual(sorted(pr1, pr2));
    expect(projIds(await get(sam, `/projects?tab=WIP&teamIds=${s3}`))).toEqual(sorted(pr1, pr2));
    // An Operation user has no Sales profiles, so a profile filter changes nothing.
    expect(projIds(await get(omar, `/projects?tab=WIP&profileIds=${p1}`))).toEqual(sorted(pr1, pr2));
    expect((await get(omar, '/projects?tab=WIP&teamIds=nope')).status).toBe(400);
  });

  it('Super Admin may filter by any team', async () => {
    const ids = projIds(await get(admin, `/projects?tab=WIP&teamIds=${ox}`));
    expect(ids).toEqual([pr3]);
  });

  it('/work/counts never filters', async () => {
    const before = (await get(omar, '/counts')).body.data;
    const withFilter = (await get(omar, `/counts?teamIds=${o1}&profileIds=${p1}`)).body.data;
    expect(withFilter).toEqual(before);
    // ADR 0056: open projects of the managed teams (pr1, pr2), not New items.
    expect(before).toMatchObject({ myWork: 2, meetings: 2, issues: 2 });
  });
});

describe('manager actions', () => {
  it('an Operation manager taps a status and takes over, both logged with the manager', async () => {
    const queue = (await get(omar, `/queue?teamIds=${o1}`)).body.data as { waitingCount: number; oldestWaiting: { id: string }; latestWaiting: { id: string } }[];
    expect(queue.length).toBe(1);
    expect(queue[0].waitingCount).toBe(2);
    const [a, b] = [queue[0].oldestWaiting, queue[0].latestWaiting];
    const tapped = await post(omar, `/items/${a.id}/status`, { status: 'ACKNOWLEDGED' });
    expect(tapped.status).toBe(200);
    expect(tapped.body.data.items.find((i: { id: string }) => i.id === a.id).owner.id).toBe(omar.id);

    await post(oscar, `/items/${b.id}/status`, { status: 'ACKNOWLEDGED' });
    const took = await post(omar, `/items/${b.id}/take-over`);
    expect(took.status).toBe(200);

    const events = await prisma.workEvent.findMany({ where: { itemId: { in: [a.id, b.id] }, actorId: omar.id }, select: { type: true, itemId: true } });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'STATUS_CHANGED', itemId: a.id }),
        expect.objectContaining({ type: 'TOOK_OVER', itemId: b.id }),
      ]),
    );
  });
});
