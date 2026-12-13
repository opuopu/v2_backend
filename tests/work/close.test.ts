import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-182 / ADR 0038: Close takes a project out of the Open tab for both sides; any message brings it back.

const pushed = vi.hoisted(() => ({ calls: [] as { userIds: string[]; body: string; url: string }[], live: [] as { ids: string[]; event: { type?: string; projectId?: string } }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: { type?: string; projectId?: string }) => {
    pushed.live.push({ ids, event });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async (userIds: string[], notice: { body: string; url: string }) => {
    pushed.calls.push({ userIds, body: notice.body, url: notice.url });
  },
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WC-${tag}-${name}`, fullName: name, email: `wc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
const rows = (type: string, itemId: string) =>
  prisma.notification.findMany({ where: { type, payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true, payload: true } });

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, blocked: U, gone: U, salesBlocked: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';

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

const opsPeople = () => [rakib, sumaiya, imran, mona].map((u) => u.id);
const salesPeople = () => [nadia, tanvir, lina].map((u) => u.id);

const holdShifts: string[] = [];
beforeAll(async () => {
  [rakib, sumaiya, imran, mona, nadia, tanvir, lina, outsider] = await Promise.all(
    ['Rakib', 'Sumaiya', 'Imran', 'Mona', 'Nadia', 'Tanvir', 'Lina', 'Outsider'].map((n) => mk(n)),
  );
  blocked = await mk('Blocked', { accountStatus: 'BLOCKED' });
  gone = await mk('Gone', { deletedAt: new Date() });
  salesBlocked = await mk('SalesBlocked', { accountStatus: 'BLOCKED' });
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: blocked.id, unitId: crafters },
      { userId: gone.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: salesBlocked.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
    ],
  });
  await prisma.user.update({ where: { id: lina.id }, data: { notifyBrowser: false } });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `wc_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile)); // T-279: Sales members list only held profiles
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wc ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `WC-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `wc_${tag}_a`, profileId: profile, clientUserId: `Harbor ${tag}`,
        name: `Harbor ${tag}`, deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WC-${tag}-` } }, [rakib.id, sumaiya.id]);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WC-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WC-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wc_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const queueHas = async (as: U) => (await get(as, '/queue')).body.data.some((i: { project: { id: string } }) => i.project.id === harbor);
const openRow = async (as: U) => (await get(as, '/open-projects')).body.data.find((p: { id: string }) => p.id === harbor);
const inOpenTab = async (as: U) => (await queueHas(as)) || !!(await openRow(as));
const events = async (type: string) => prisma.workEvent.findMany({ where: { projectId: harbor, type: type as never }, orderBy: { id: 'asc' }, select: { actorId: true, meta: true } });

beforeEach(() => {
  pushed.live = [];
});

describe('close and reopen', () => {
  let itemId = '';

  it('a project with no message yet is not in the Open tab; a first message opens it with no "reopened" note', async () => {
    expect(await inOpenTab(rakib)).toBe(false);
    itemId = (await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Logo needs a change' })).body.data.itemId;
    expect(await queueHas(rakib)).toBe(true);
    // The sender's side has nothing waiting on it, so it sees the project row.
    expect(await openRow(nadia)).toMatchObject({ id: harbor, canClose: true, lastLine: { byName: 'Nadia' } });
    expect(await events('REOPENED')).toHaveLength(0);
  });

  it('anyone on either side closes it for both, at once; labels and the KAM tab stay as they are', async () => {
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'ACKNOWLEDGED' })).status).toBe(200);
    const badgeBefore = (await get(imran, '/counts')).body.data.myWork;
    const res = await post(nadia, `/projects/${harbor}/close`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ open: false, canClose: false });
    for (const u of [rakib, imran, mona, nadia, tanvir, lina]) expect(await inOpenTab(u)).toBe(false);
    const item = await prisma.workItem.findUniqueOrThrow({ where: { id: itemId }, select: { status: true, ownerId: true } });
    expect(item).toEqual({ status: 'ACKNOWLEDGED', ownerId: rakib.id });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: { status: true } })).status).toBe('WIP');
    expect((await get(rakib, '/projects?tab=WIP')).body.data.some((p: { id: string }) => p.id === harbor)).toBe(true);
    expect((await get(imran, '/counts')).body.data.myWork).toBeLessThanOrEqual(badgeBefore);
    const closed = await events('CLOSED');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ actorId: nadia.id, meta: { side: 'SALES' } });
    // The close announcement is the last work_changed (the label change before it sends a quiet one).
    const live = pushed.live.filter((l) => l.event.type === 'work_changed').at(-1);
    for (const u of [rakib, imran, mona, nadia, lina]) expect(live?.ids).toContain(u.id);
    // T-282: a Sales member who does not hold the profile does not see the project, so gets none of its events.
    for (const u of [outsider, tanvir]) expect(live?.ids).not.toContain(u.id);
  });

  it('closing again changes nothing and logs nothing; read-only and outside people are refused', async () => {
    expect((await post(rakib, `/projects/${harbor}/close`)).status).toBe(200);
    expect(await events('CLOSED')).toHaveLength(1);
    expect((await post(outsider, `/projects/${harbor}/close`)).status).toBe(404);
    const viewer = await mk('Viewer', { systemRole: 'VIEWER' });
    expect((await post(viewer, `/projects/${harbor}/close`)).status).toBe(403);
  });

  it('a quick update brings it back for both sides, with a "reopened" note before the message', async () => {
    const res = await post(rakib, `/projects/${harbor}/quick`, { phrase: 0 });
    expect(res.status).toBe(200);
    for (const u of [rakib, nadia]) expect(await inOpenTab(u)).toBe(true);
    const reopened = await events('REOPENED');
    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({ actorId: rakib.id, meta: { side: 'OPERATION', byName: 'Rakib' } });
    const order = await prisma.workEvent.findMany({ where: { projectId: harbor }, orderBy: { id: 'desc' }, take: 2, select: { type: true } });
    expect(order.map((e) => e.type)).toEqual(['POSTED', 'REOPENED']);
    expect(pushed.live.some((l) => l.event.type === 'work_changed')).toBe(true);
  });

  it('every kind of message reopens it', async () => {
    // T-334 / ADR 0071 §6: a Sales member who does not hold the profile cannot post on it, so the Sales Lead posts the
    // second kind; Tanvir (same team, no hold) is refused.
    expect((await post(tanvir, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE', body: 'Another update here' })).status).toBe(403);
    const kinds: [U, string][] = [[nadia, 'CLIENT_MESSAGE'], [lina, 'CLIENT_WANTS_UPDATE'], [rakib, 'WORK_UPDATE'], [imran, 'ASK_FEEDBACK']];
    for (const [who, kind] of kinds) {
      await post(lina, `/projects/${harbor}/close`);
      expect(await inOpenTab(rakib)).toBe(false);
      const res = await post(who, `/projects/${harbor}/items`, { kind, body: 'Another update here' });
      expect(res.status).toBe(200);
      expect(await inOpenTab(rakib)).toBe(true);
      expect(await inOpenTab(nadia)).toBe(true);
    }
    expect(await events('REOPENED')).toHaveLength(5);
  });

  it('the project view says whether it is open', async () => {
    expect((await get(rakib, `/projects/${harbor}?peek=1`)).body.data).toMatchObject({ open: true, canClose: true });
  });
});
