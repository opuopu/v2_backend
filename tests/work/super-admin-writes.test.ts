import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0121: a Super Admin on neither team writes in every thread. A plain message moves no turn and waits on nobody;
// Draft and Delivery are Operation posts; Sales kinds are Sales posts. Viewers stay read-only.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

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
    data: { employeeId: `SAW-${tag}-${name}`, fullName: name, email: `saw-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);

let rakib: U, imran: U, nadia: U, lina: U, admin: U, viewer: U;
const units: string[] = [];
const holdShifts: string[] = [];
let sourceId = '';
let harbor = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const view = async (as: U) => (await get(as, `/projects/${harbor}?peek=1`)).body.data;
const turn = () => prisma.threadTurn.findUnique({ where: { projectId: harbor }, select: { side: true, latestItemId: true } });
const item = (id: string) => prisma.workItem.findUniqueOrThrow({ where: { id }, select: { fromSide: true, status: true, qcState: true, updateType: true } });
const noticed = async (itemId: string) =>
  (await prisma.notification.findMany({ where: { type: 'WORK_ITEM_NEW', payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true } })).map((n) => n.recipientId);

beforeAll(async () => {
  [rakib, imran, nadia, lina, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Imran'), mk('Nadia'), mk('Lina'), mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `saw_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `saw ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `SAW-${tag}-harbor`, sourceId, rowHash: 'harbor', profileName: `saw_${tag}_a`, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `SAW-${tag}-` } }, [rakib.id], true);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `SAW-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `SAW-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `saw_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('ADR 0121 · Super Admin writes in every thread', () => {
  it('opens the thread for writing to the Super Admin, not to a Viewer', async () => {
    const v = await view(admin);
    expect(v.readOnly).toBe(false);
    expect(v.adminActs).toBe(true);
    const w = await view(viewer);
    expect(w.readOnly).toBe(true);
    expect(w.adminActs).toBe(false);
    expect((await post(viewer, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'viewer says hi' })).status).toBe(403);
    // Team people keep their own side and are not admins here.
    expect((await view(rakib)).adminActs).toBe(false);
  });

  it('a plain message reaches both sides and moves no turn', async () => {
    const r1 = await post(nadia, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Client asks for the draft' });
    expect(r1.status).toBe(200);
    const before = await turn();
    expect(before?.side).toBe('OPERATION');
    const res = await post(admin, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Please share the draft today' });
    expect(res.status).toBe(200);
    const id = res.body.data.itemId as string;
    expect(await item(id)).toMatchObject({ status: 'DONE', qcState: null, updateType: 'UPDATE' });
    expect(await turn()).toEqual(before);
    const to = await noticed(id);
    expect(to).toContain(rakib.id);
    expect(to).toContain(nadia.id);
    expect(to).not.toContain(admin.id);
  });

  it('a Draft and a Delivery count as Operation and go straight to Sales', async () => {
    for (const updateType of ['DRAFT', 'DELIVERY'] as const) {
      const res = await post(admin, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: `Homepage ${updateType} ready`, updateType });
      expect(res.status).toBe(200);
      expect(res.body.data.held).toBe(false);
      expect(await item(res.body.data.itemId)).toMatchObject({ fromSide: 'OPERATION', status: 'NEW', qcState: null, updateType });
      expect((await turn())?.side).toBe('SALES');
    }
  });

  it('a Sales kind counts as Sales', async () => {
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const res = await post(admin, `/projects/${harbor}/items`, { kind: 'MEETING', body: '', meeting: { scheduledAt: at } });
    expect(res.status).toBe(200);
    expect((await item(res.body.data.itemId)).fromSide).toBe('SALES');
    const ask = await post(admin, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' });
    expect(ask.status).toBe(200);
    expect((await item(ask.body.data.itemId)).fromSide).toBe('SALES');
    expect((await turn())?.side).toBe('OPERATION');
  });

  it('looking in does not mark Operation messages as opened by Sales', async () => {
    const r = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'A note for Sales' });
    await get(admin, `/projects/${harbor}`);
    const row = await prisma.workItem.findUniqueOrThrow({ where: { id: r.body.data.itemId }, select: { firstOpenedAt: true } });
    expect(row.firstOpenedAt).toBeNull();
  });
});
