import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0155: several members per order. Each member gets what a single assignee got; assigneeId mirrors the earliest.

const sent = vi.hoisted(() => [] as { ids: string[]; event: Record<string, unknown> }[]);

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: unknown) => {
    sent.push({ ids, event: event as Record<string, unknown> });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { dropHolds, holdProfile } from '../helpers/hold';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { moveOrder } from '../../src/modules/Sync/kam.dedup';
import { activeCountByUser, assigneeIdsOf } from '../../src/modules/Work/work.assignees';
import { moveToTeam } from '../../src/modules/Work/work.thread';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OM-${tag}-${name}`, fullName: name, email: `om-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nusrat: U, sumaiya: U, imran: U, lina: U, nadia: U, admin: U, farhan: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let crafters = '';
let pixel = '';
let harbor = '';
let profile = '';
let order = '';
let sourceId = '';
let opsLine = '';
const holdShifts: string[] = [];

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

beforeAll(async () => {
  [nusrat, sumaiya, imran, lina, nadia, admin, farhan] = await Promise.all([
    mk('Nusrat'), mk('Sumaiya'), mk('Imran'), mk('Lina'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Farhan'),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  opsLine = await unit('Web line', 'SERVICE_LINE', ops);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  pixel = await unit('Pixel Forge', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const salesTeam = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: nusrat.id, unitId: pixel },
      { userId: farhan.id, unitId: pixel, position: 'HEAD' },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  const profileName = `om_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: salesTeam }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `om ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `OM-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor Bakery ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OM-${tag}-1`, orderNumber: `OM-${tag}-1`, kamStatus: 'WIP', deadlineAt: new Date('2027-02-20T12:00:00.000Z'), startDate: new Date('2026-12-01') }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = (await prisma.project.findMany({ where: { sourceId }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: projectIds } }, select: { id: true } })).map((o) => o.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: orderIds } } });
  await prisma.auditLog.deleteMany({ where: { entity: 'PROJECT', entityId: { in: projectIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: projectIds } }, data: { currentOrderId: null } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectAssignee.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.order.updateMany({ where: { id: order }, data: { assigneeId: null, assignedAt: null, deliveredByTeamId: null, deliveredBy: null, opsStage: 'TODO' } });
  await prisma.orderAssignee.deleteMany({ where: { orderId: order } });
  sent.length = 0;
});

const assign = (as: U, ids: string[]) => request(app).post(`/api/v1/work/orders/${order}/assign`).set(auth(as.id)).send({ assigneeIds: ids });
const rows = () => assigneeIdsOf(prisma, order);
const mirror = async () => (await prisma.order.findUniqueOrThrow({ where: { id: order }, select: { assigneeId: true } })).assigneeId;
const myWork = async (who: U): Promise<string[]> => {
  const res = await request(app).get('/api/v1/work/my-projects').set(auth(who.id));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data.running as { orderId: string | null }[]).map((r) => r.orderId ?? '');
};
const both = async () => {
  const res = await assign(imran, [nusrat.id, sumaiya.id]);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

describe('ADR 0155 · several members per order', () => {
  it('1. one member works as today: row, mirror, My Work, notice', async () => {
    const res = await assign(imran, [nusrat.id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await rows()).toEqual([nusrat.id]);
    expect(await mirror()).toBe(nusrat.id);
    expect(await myWork(nusrat)).toContain(order);
    expect(await prisma.notification.count({ where: { recipientId: nusrat.id, type: 'ORDER_ASSIGNED' } })).toBeGreaterThan(0);
  });

  it('2. both members see the order in My Work', async () => {
    await both();
    expect(await rows()).toEqual([nusrat.id, sumaiya.id]);
    expect(await mirror()).toBe(nusrat.id);
    expect(await myWork(nusrat)).toContain(order);
    expect(await myWork(sumaiya)).toContain(order);
  });

  it('3. both get the new-message notification when Sales posts', async () => {
    await both();
    const since = new Date();
    const res = await request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(nadia.id)).send({ kind: 'CLIENT_MESSAGE', body: 'The client sent the new logo files' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    for (const who of [nusrat, sumaiya]) expect(await prisma.notification.count({ where: { recipientId: who.id, createdAt: { gte: since } } }), who.id).toBeGreaterThan(0);
  });

  it('4. both count in active orders (assign list and desk count)', async () => {
    await both();
    const res = await request(app).get(`/api/v1/work/orders/${order}/assign-list`).set(auth(imran.id));
    expect(res.status).toBe(200);
    const members = res.body.data.members as { id: string; activeOrders: number }[];
    expect(members.find((m) => m.id === nusrat.id)?.activeOrders).toBe(1);
    expect(members.find((m) => m.id === sumaiya.id)?.activeOrders).toBe(1);
    const counts = await activeCountByUser(prisma, [nusrat.id, sumaiya.id], { id: order });
    expect([counts.get(nusrat.id), counts.get(sumaiya.id)]).toEqual([1, 1]);
  });

  it('5. both may start the work and post (moving a card stays with the Lead)', async () => {
    await both();
    const stage = await request(app).post(`/api/v1/work/orders/${order}/start`).set(auth(sumaiya.id)).send({});
    expect(stage.status, JSON.stringify(stage.body)).toBe(200);
    const post = await request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(nusrat.id)).send({ kind: 'WORK_UPDATE', body: 'Header and menu are ready' });
    expect(post.status, JSON.stringify(post.body)).toBe(200);
  });

  it('6. removing one keeps the other; the removed one is told and loses access', async () => {
    await both();
    const res = await assign(imran, [sumaiya.id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await rows()).toEqual([sumaiya.id]);
    expect(await mirror()).toBe(sumaiya.id);
    expect(await myWork(sumaiya)).toContain(order);
    expect(await myWork(nusrat)).not.toContain(order);
    expect(await prisma.notification.count({ where: { recipientId: nusrat.id, type: 'ORDER_REASSIGNED_AWAY' } })).toBeGreaterThan(0);
    expect((await request(app).post(`/api/v1/work/orders/${order}/start`).set(auth(nusrat.id)).send({})).status).toBeOneOf([403, 404]);
  });

  it('7. a team change keeps a member also in the new team and removes the others', async () => {
    await both();
    const tree = await getOrgTree();
    await prisma.$transaction(
      (tx) => moveToTeam(tx, tree, { projectId: harbor, orderId: order, team: { id: pixel, name: `Pixel Forge ${tag}`, serviceLineId: opsLine }, actorId: admin.id, side: 'OPERATION', how: 'PORTAL', now: new Date() } as Parameters<typeof moveToTeam>[2]),
      { timeout: 60_000, maxWait: 60_000 },
    );
    expect(await rows()).toEqual([nusrat.id]);
    expect(await mirror()).toBe(nusrat.id);
    // Back to Code Crafters for the later tests.
    const p = await prisma.order.findUniqueOrThrow({ where: { id: order }, select: { projectId: true } });
    if (p.projectId !== harbor) await prisma.order.update({ where: { id: order }, data: { projectId: harbor } });
    await prisma.project.update({ where: { id: harbor }, data: { teamId: crafters, currentOrderId: order } });
  });

  it('8. a KAM dedup merge gives the kept order the union of members', async () => {
    await both();
    const dup = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OM-${tag}-dup`, orderNumber: `OM-${tag}-dup`, kamStatus: 'WIP' }, select: { id: true } })).id;
    await prisma.orderAssignee.create({ data: { orderId: dup, userId: farhan.id, assignedAt: new Date() } });
    await prisma.orderAssignee.create({ data: { orderId: dup, userId: sumaiya.id, assignedAt: new Date() } });
    await prisma.$transaction((tx) => moveOrder(tx, dup, order), { timeout: 60_000, maxWait: 60_000 });
    expect(new Set(await rows())).toEqual(new Set([nusrat.id, sumaiya.id, farhan.id]));
    expect((await rows())[0]).toBe(nusrat.id);
    expect(await mirror()).toBe(nusrat.id);
  });

  it('9. the DB trigger: assigneeId set, changed and cleared keep the rows in step', async () => {
    await prisma.order.update({ where: { id: order }, data: { assigneeId: nusrat.id, assignedAt: new Date() } });
    expect(await rows()).toEqual([nusrat.id]);
    await prisma.order.update({ where: { id: order }, data: { assigneeId: sumaiya.id } });
    expect(await rows()).toEqual([sumaiya.id]);
    await prisma.orderAssignee.create({ data: { orderId: order, userId: nusrat.id, assignedAt: new Date() } });
    await prisma.order.update({ where: { id: order }, data: { assigneeId: null } });
    expect(await rows()).toEqual([]);
  });
});
