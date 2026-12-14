import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0085: My Work Projects holds every thread of the scope; a person archives a thread for themselves only.
// "Close project" is gone (POST /projects/:id/close answers 404).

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

beforeEach(() => {
  pushed.live = [];
});

const list = async (as: U, filter: string) => {
  const res = await get(as, `/my-tickets?filter=${filter}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as { counts: { projects: number; archived: number }; rows: { projectId: string; archived: boolean }[] };
};
const has = async (as: U, filter: string) => (await list(as, filter)).rows.some((r) => r.projectId === harbor);
const archive = (as: U) => request(app).put(`/api/v1/work/projects/${harbor}/archive`).set(auth(as.id));
const unarchive = (as: U) => request(app).delete(`/api/v1/work/projects/${harbor}/archive`).set(auth(as.id));

describe('ADR 0085: Projects list and archive', () => {
  it('a project with no message yet is already in Projects for Operation and Sales', async () => {
    expect(await has(rakib, 'PROJECTS')).toBe(true);
    expect(await has(imran, 'PROJECTS')).toBe(true);
    expect(await has(nadia, 'PROJECTS')).toBe(true);
    expect(await has(outsider, 'PROJECTS')).toBe(false);
  });

  it('archiving moves it to Archived for that person only; the counts follow', async () => {
    const before = (await list(imran, 'PROJECTS')).counts;
    const res = await archive(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ archived: true });
    expect((await archive(imran)).status).toBe(200);
    expect(await has(imran, 'PROJECTS')).toBe(false);
    const arch = await list(imran, 'ARCHIVED');
    expect(arch.rows.find((r) => r.projectId === harbor)).toMatchObject({ archived: true });
    expect(arch.counts).toMatchObject({ projects: before.projects - 1, archived: before.archived + 1 });
    for (const u of [rakib, nadia]) expect(await has(u, 'PROJECTS')).toBe(true);
  });

  it('an archived thread that waits on me still shows in Waiting on me', async () => {
    const res = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Logo needs a change' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await has(imran, 'WAITING_ON_ME')).toBe(true);
    expect(await has(imran, 'PROJECTS')).toBe(false);
  });

  it('unarchiving brings it back; outside people and the old close route are refused', async () => {
    expect((await unarchive(imran)).status).toBe(200);
    expect(await has(imran, 'PROJECTS')).toBe(true);
    expect(await has(imran, 'ARCHIVED')).toBe(false);
    expect((await archive(outsider)).status).toBe(404);
    expect(await prisma.threadArchive.count({ where: { projectId: harbor } })).toBe(0);
    expect((await post(nadia, `/projects/${harbor}/close`)).status).toBe(404);
  });
});
