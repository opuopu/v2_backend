import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-340 / ADR 0074: an Operation Manager above the team can assign an order to themself. Only the caller is added
// to the pick list ("Me (Manager)", first); another Manager or an outsider gets 422; a Manager of another line 403;
// a Lead still cannot pick anyone outside the team. The order then shows in the Manager's Mine and My projects.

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
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import type { Actor } from '../../src/authz/types';
import { prisma } from '../../src/lib/prisma';
import { opsThreadScope } from '../../src/modules/Work/work.threads';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MS-${tag}-${name}`, fullName: name, email: `ms-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let nusrat: U, imran: U, manager: U, coManager: U, otherManager: U, outsider: U;
const units: string[] = [];
const sources: string[] = [];
let opsLine = '';
let crafters = '';
let harbor = '';
let order = '';

const unit = async (name: string, type: 'DEPARTMENT' | 'SERVICE_LINE' | 'TEAM', parentId: string | null) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId, ...(type === 'DEPARTMENT' ? { departmentKind: 'OPERATION' as const } : {}) }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const opsDept = async () => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  return found?.id ?? unit('Operation', 'DEPARTMENT', null);
};

beforeAll(async () => {
  [nusrat, imran, manager, coManager, otherManager, outsider] = await Promise.all([mk('Nusrat'), mk('Imran'), mk('Manager'), mk('Comanager'), mk('Othermanager'), mk('Outsider')]);
  const ops = await opsDept();
  opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherLine = await unit('Other line', 'SERVICE_LINE', ops);
  const otherTeam = await unit('Other team', 'TEAM', otherLine);
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: coManager.id, unitId: opsLine, position: 'MANAGER' },
      { userId: otherManager.id, unitId: otherLine, position: 'HEAD' },
      { userId: outsider.id, unitId: otherTeam },
    ],
  });
  invalidateOrgTree();
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ms ${tag}`, createdById: manager.id },
      select: { id: true },
    })
  ).id;
  sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `MS-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `ms_${tag}`, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `MS-${tag}-1`, orderNumber: `MS-${tag}-1`, kamStatus: 'WIP', startDate: new Date('2026-11-01') }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: order } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.order.updateMany({ where: { projectId: harbor }, data: { assigneeId: null, assignedAt: null, opsStage: 'TODO' } });
});

const assign = (as: U, assigneeId: string) => request(app).post(`/api/v1/work/orders/${order}/assign`).set(auth(as.id)).send({ assigneeId });
const listFor = (as: U) => request(app).get(`/api/v1/work/orders/${order}/assign-list`).set(auth(as.id));
const assigneeOf = async () => (await prisma.order.findUniqueOrThrow({ where: { id: order }, select: { assigneeId: true } })).assigneeId;

describe('T-340 · pick list', () => {
  it('a Manager above the team sees "Me (Manager)" first, and no other Manager', async () => {
    const res = await listFor(manager);
    expect(res.status).toBe(200);
    const members = res.body.data.members as { id: string; name: string; self: boolean; line: string }[];
    expect(members[0]).toMatchObject({ id: manager.id, name: 'Me (Manager)', self: true, line: 'Me (Manager) · 0 active orders' });
    expect(members.filter((m) => m.self)).toHaveLength(1);
    const ids = members.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining([nusrat.id, imran.id]));
    expect(ids).not.toContain(coManager.id);
    expect(ids).not.toContain(otherManager.id);
  });

  it('the Lead sees only the team, with no "Me (Manager)" row', async () => {
    const res = await listFor(imran);
    expect(res.status).toBe(200);
    const members = res.body.data.members as { id: string; name: string; self: boolean }[];
    expect(members.some((m) => m.self || m.name === 'Me (Manager)')).toBe(false);
    expect(members.map((m) => m.id)).not.toContain(manager.id);
  });

  it('a Manager of another line gets 403', async () => {
    expect((await listFor(otherManager)).status).toBe(403);
  });
});

describe('T-340 · assign', () => {
  it('a Manager above the team assigns the order to themself; the order keeps its team', async () => {
    const res = await assign(manager, manager.id);
    expect(res.status).toBe(200);
    expect(res.body.data.assignee).toEqual({ id: manager.id, name: 'Manager' });
    expect(await assigneeOf()).toBe(manager.id);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order }, select: { deliveredByTeamId: true, project: { select: { teamId: true } } } });
    expect(o.deliveredByTeamId).toBeNull();
    expect(o.project.teamId).toBe(crafters);
    // Never a notice to the actor.
    expect(await prisma.notification.count({ where: { recipientId: manager.id, type: 'ORDER_ASSIGNED' } })).toBe(0);
  });

  it('the order then shows in the Manager\'s My projects (mine) and Mine thread scope', async () => {
    expect((await assign(manager, manager.id)).status).toBe(200);
    const mp = await request(app).get('/api/v1/work/my-projects').set(auth(manager.id));
    expect(mp.status).toBe(200);
    const row = (mp.body.data.running as { orderId: string; mine: boolean; assignee: { id: string } | null }[]).find((r) => r.orderId === order);
    expect(row).toMatchObject({ mine: true, assignee: { id: manager.id } });

    const actor: Actor = { id: manager.id, systemRole: 'USER', accountStatus: 'ACTIVE', deleted: false, memberships: [{ unitId: opsLine, position: 'HEAD' }], toolPermissions: [], isComplaintManager: false };
    const scope = await opsThreadScope(actor, await getOrgTree(), { mine: true });
    expect(scope).not.toBeNull();
    const ids = (await prisma.project.findMany({ where: { AND: [scope!.where, { id: harbor }] }, select: { id: true } })).map((p) => p.id);
    expect(ids).toEqual([harbor]);
  });

  it('a Manager of another line cannot assign themself (403)', async () => {
    expect((await assign(otherManager, otherManager.id)).status).toBe(403);
    expect(await assigneeOf()).toBeNull();
  });

  it('assigning another Manager or an outsider gets 422', async () => {
    const other = await assign(manager, coManager.id);
    expect(other.status).toBe(422);
    expect(other.body.message).toBe("Pick someone from this order's team.");
    expect((await assign(manager, otherManager.id)).status).toBe(422);
    expect((await assign(manager, outsider.id)).status).toBe(422);
    expect(await assigneeOf()).toBeNull();
  });

  it('a Lead still cannot assign anyone outside the team, the Manager included (422)', async () => {
    expect((await assign(imran, manager.id)).status).toBe(422);
    expect((await assign(imran, outsider.id)).status).toBe(422);
    expect(await assigneeOf()).toBeNull();
    expect((await assign(imran, nusrat.id)).status).toBe(200);
  });

  it('a Manager can still give it to a team member', async () => {
    expect((await assign(manager, nusrat.id)).status).toBe(200);
    expect(await assigneeOf()).toBe(nusrat.id);
  });
});

describe('ADR 0136 · a delivered order still takes a member', () => {
  it('the Lead gives a delivered order to a member, with no "New task" alert; a cancelled one stays closed', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'DELIVERED', kamStatus: 'DELIVERED' } });
    try {
      const before = await prisma.notification.count({ where: { recipientId: nusrat.id } });
      const res = await assign(imran, nusrat.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await assigneeOf()).toBe(nusrat.id);
      expect(await prisma.notification.count({ where: { recipientId: nusrat.id } })).toBe(before);
      await prisma.order.update({ where: { id: order }, data: { assigneeId: null, opsStage: 'DONE', kamStatus: 'CANCELLED' } });
      expect((await assign(imran, nusrat.id)).status).toBe(409);
    } finally {
      await prisma.order.update({ where: { id: order }, data: { kamStatus: 'WIP' } });
    }
  });
});
