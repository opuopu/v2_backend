import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-258 / ADR 0056: Open counts open projects of the person's teams, the same for both sides. Close and reopen
// change it for both sides, and both sides get the live work_changed event.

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
    data: { employeeId: `WO-${tag}-${name}`, fullName: name, email: `wo-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
const rows = (type: string, itemId: string) =>
  prisma.notification.findMany({ where: { type, payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true, payload: true } });

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, blocked: U, gone: U, salesBlocked: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let second = '';
let third = '';
let otherOpsId = '';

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
  const profile = (await prisma.profile.create({ data: { name: `wo_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile)); // T-279: Sales members list only held profiles
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wo ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `WO-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `wo_${tag}_a`, profileId: profile, clientUserId: `Harbor ${tag}`,
        name: `Harbor ${tag}`, deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  otherOpsId = otherOps;
  const extra = (key: string, teamId: string) =>
    prisma.project.create({
      data: {
        orderNumber: `WO-${tag}-${key}`, sourceId, rowHash: key, profileName: `wo_${tag}_a`, profileId: profile, clientUserId: `${key} ${tag}`,
        name: `${key} ${tag}`, deliveredBy: 'x', teamId, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    });
  second = (await extra('second', crafters)).id;
  third = (await extra('third', otherOps)).id;
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WO-${tag}-` } }, [rakib.id, sumaiya.id], true);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WO-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: [harbor, second, third] } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: [harbor, second, third] } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WO-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wo_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const myWork = async (as: U) => (await get(as, '/counts')).body.data.myWork as number;
const openTab = async (as: U, qs = '') => (await get(as, `/tab-counts${qs}`)).body.data as Record<string, number>;
const both = async () => ({ ops: await myWork(rakib), sales: await myWork(nadia), opsTab: (await openTab(rakib)).open, salesTab: (await openTab(nadia)).open });
const close = (as: U) => post(as, `/projects/${harbor}/close`);
/** Users that got a work_changed for harbor through the fan-out job since `from`. */
const changedFor = (from: number) =>
  new Set(
    pushed.live
      .slice(from)
      .filter((l) => l.event.type === 'work_changed' && l.event.projectId === harbor)
      .flatMap((l) => l.ids.map((id) => id.replace(/^personal:/, ''))),
  );

beforeEach(() => {
  pushed.calls = [];
});

describe('ADR 0056: Open = open projects of my teams', () => {
  beforeAll(async () => {
    await prisma.project.updateMany({ where: { id: { in: [harbor, second, third] } }, data: { workOpen: true } });
  });

  it('is the same set for both sides, in the menu badge and the Open tab; no waiting split', async () => {
    // Ops (Code Crafters) has harbor and second; Sales Team A has all three projects.
    expect(await both()).toEqual({ ops: 2, sales: 3, opsTab: 2, salesTab: 3 });
    expect(await openTab(nadia)).not.toHaveProperty('waiting');
  });

  it('a Manager sees the total over their teams, and the team filter narrows it', async () => {
    expect(await myWork(mona)).toBe(3);
    expect((await openTab(mona)).open).toBe(3);
    expect((await openTab(mona, `?teamIds=${otherOpsId}`)).open).toBe(1);
    const teams = (await get(mona, '/me')).body.data.teams as { id: string; waiting: number }[];
    expect(teams.find((t) => t.id === otherOpsId)?.waiting).toBe(1);
  });

  it('a post or a label on an open project changes no count', async () => {
    const before = await both();
    const itemId = (await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Still open' })).body.data.itemId;
    expect(await both()).toEqual(before);
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'ACKNOWLEDGED' })).status).toBe(200);
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'DONE' })).status).toBe(200);
    expect(await both()).toEqual(before);
  });

  it("a plain post sends work_changed to the actor's own side; the other side gets the notice", async () => {
    const from = pushed.live.length;
    const itemId = (await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Teammates refresh' })).body.data.itemId;
    const got = changedFor(from);
    for (const u of [nadia, lina]) expect(got.has(u.id)).toBe(true);
    // T-282: Tanvir does not hold the profile, so the project is not in his lists and he gets none of its events.
    // T-281: the Ops Manager gets no notice but still sees the list change (quiet work_changed).
    for (const u of [rakib, sumaiya, imran, tanvir]) expect(got.has(u.id)).toBe(false);
    expect((await rows('WORK_ITEM_NEW', itemId)).map((r) => r.recipientId)).toContain(rakib.id);
  });
});

describe('ADR 0056: Close and reopen move the count for both sides, live', () => {
  const closeAndCheck = async (by: U) => {
    const before = await both();
    const from = pushed.live.length;
    expect((await close(by)).status).toBe(200);
    expect(await both()).toEqual({ ops: before.ops - 1, sales: before.sales - 1, opsTab: before.opsTab - 1, salesTab: before.salesTab - 1 });
    const got = changedFor(from);
    for (const u of [rakib, sumaiya, imran, mona, nadia, lina]) expect(got.has(u.id)).toBe(true);
    return { ops: before.ops - 1, sales: before.sales - 1 };
  };
  const reopenCheck = async (send: () => Promise<{ status: number }>, closed: { ops: number; sales: number }) => {
    const from = pushed.live.length;
    const t0 = Date.now();
    expect((await send()).status).toBe(200);
    const got = changedFor(from);
    // The fan-out job (run inline here) has reached both sides by the time the request answers.
    expect(Date.now() - t0).toBeLessThan(1000);
    for (const u of [rakib, sumaiya, imran, mona, nadia, lina]) expect(got.has(u.id)).toBe(true);
    expect(got.has(outsider.id)).toBe(false);
    const c = await both();
    expect(c.ops).toBe(closed.ops + 1);
    expect(c.sales).toBe(closed.sales + 1);
  };

  it('Close drops it for both; a client message reopens it for both', async () => {
    const closed = await closeAndCheck(nadia);
    await reopenCheck(() => post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Client is back' }), closed);
  });

  it('an Ops update reopens it', async () => {
    const closed = await closeAndCheck(rakib);
    await reopenCheck(() => post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'One more change' }), closed);
  });

  it('a quick update reopens it', async () => {
    const closed = await closeAndCheck(nadia);
    await reopenCheck(() => post(rakib, `/projects/${harbor}/quick`, { phrase: 0 }), closed);
  });

  it('a one-tap request reopens it', async () => {
    const closed = await closeAndCheck(rakib);
    // T-334 / ADR 0071: a plain Sales member posts only while holding the profile, so Nadia (the holder) sends it.
    await reopenCheck(() => post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' }), closed);
  });

  it('a label on a closed project does not reopen it or change the count', async () => {
    const itemId = (await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Label after close' })).body.data.itemId;
    const closed = await closeAndCheck(nadia);
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'ACKNOWLEDGED' })).status).toBe(200);
    const c = await both();
    expect(c.ops).toBe(closed.ops);
    expect(c.sales).toBe(closed.sales);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: { workOpen: true } })).workOpen).toBe(false);
  });
});
