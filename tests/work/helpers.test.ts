import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-293 / ADR 0060 §6.4: the Ops Lead of the project's team, a Manager above it or Super Admin adds and removes a
// helper from the same team; log line, audit row, notice and assignment.changed are written.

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
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `PH-${tag}-${name}`, fullName: name, email: `ph-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nusrat: U, sumaiya: U, imran: U, manager: U, outsider: U, otherHead: U, lina: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let order = '';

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
  [nusrat, sumaiya, imran, manager, outsider, otherHead, lina, admin, viewer] = await Promise.all([
    mk('Nusrat'), mk('Sumaiya'), mk('Imran'), mk('Manager'), mk('Outsider'), mk('Otherhead'), mk('Lina'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const salesTeam = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ph ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `PH-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `ph_${tag}`, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `PH-${tag}-1`, orderNumber: `PH-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `PH-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'PROJECT_HELPER', entityId: harbor } });
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  sent.length = 0;
});

const add = (as: U, userId: string) => request(app).post(`/api/v1/work/projects/${harbor}/helpers`).set(auth(as.id)).send({ userId });
const remove = (as: U, userId: string) => request(app).delete(`/api/v1/work/projects/${harbor}/helpers/${userId}`).set(auth(as.id));
const helperIds = async () => (await prisma.projectHelper.findMany({ where: { projectId: harbor }, select: { userId: true } })).map((h) => h.userId).sort();

describe('T-293 · add helper', () => {
  it('the team Lead adds Nusrat: row, log line, audit, notice, assignment.changed', async () => {
    const res = await add(imran, nusrat.id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.message).toBe('Nusrat can now see this project.');
    const row = await prisma.projectHelper.findFirstOrThrow({ where: { projectId: harbor, userId: nusrat.id } });
    expect(row.addedById).toBe(imran.id);

    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: harbor, type: 'HELPER_ADDED' }, orderBy: { id: 'desc' } });
    expect(ev.actorId).toBe(imran.id);
    expect(ev.meta).toMatchObject({ userId: nusrat.id, line: 'Nusrat added as helper by Imran' });

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'PROJECT_HELPER', entityId: harbor }, orderBy: { id: 'desc' } });
    expect(audit).toMatchObject({ action: 'HELPER_ADD', actorId: imran.id });

    const n = await prisma.notification.findFirstOrThrow({ where: { recipientId: nusrat.id, type: 'HELPER_ADDED' }, orderBy: { id: 'desc' } });
    expect((n.payload as { text: string }).text).toBe(`Imran added you as helper on Harbor ${tag}`);

    const live = sent.find((s) => s.event.type === 'assignment.changed');
    expect(live?.event).toEqual({ type: 'assignment.changed', projectId: harbor, orderId: order, helperId: nusrat.id, change: 'HELPER_ADDED' });
    expect(live?.ids).toEqual(expect.arrayContaining([nusrat.id]));
  });

  it('a duplicate add is refused', async () => {
    expect((await add(imran, nusrat.id)).status).toBe(201);
    const res = await add(imran, nusrat.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Already a helper on this project.');
  });

  it('the Operation Manager and Super Admin may add', async () => {
    expect((await add(manager, nusrat.id)).status).toBe(201);
    expect((await add(admin, sumaiya.id)).status).toBe(201);
    expect(await helperIds()).toEqual([nusrat.id, sumaiya.id].sort());
  });

  it('refused for an Ops member, another team\'s Lead, a Sales Lead and a Viewer', async () => {
    for (const who of [sumaiya, otherHead, lina, viewer]) {
      const res = await add(who, nusrat.id);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
    }
    expect(await helperIds()).toEqual([]);
  });

  it('a helper from another team is refused', async () => {
    const res = await add(imran, outsider.id);
    expect(res.status).toBe(422);
    expect(res.body.message).toBe("Pick someone from this project's team.");
    expect(await helperIds()).toEqual([]);
  });

  it('the list shows helpers and the members left to add (Lead only)', async () => {
    await add(imran, nusrat.id);
    const res = await request(app).get(`/api/v1/work/projects/${harbor}/helpers`).set(auth(imran.id));
    expect(res.status).toBe(200);
    expect(res.body.data.helpers.map((h: { userId: string }) => h.userId)).toEqual([nusrat.id]);
    const ids = res.body.data.members.map((m: { id: string }) => m.id);
    expect(ids).toContain(sumaiya.id);
    expect(ids).not.toContain(nusrat.id);
    expect((await request(app).get(`/api/v1/work/projects/${harbor}/helpers`).set(auth(sumaiya.id))).status).toBe(403);
  });
});

describe('T-293 · remove helper', () => {
  it('Super Admin removes: row gone, log line, audit, event; a second remove is 404', async () => {
    await add(imran, nusrat.id);
    sent.length = 0;
    const res = await remove(admin, nusrat.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await helperIds()).toEqual([]);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: harbor, type: 'HELPER_REMOVED' }, orderBy: { id: 'desc' } });
    expect(ev.meta).toMatchObject({ userId: nusrat.id, line: 'Nusrat removed as helper by Admin' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'PROJECT_HELPER', entityId: harbor }, orderBy: { id: 'desc' } });
    expect(audit).toMatchObject({ action: 'HELPER_REMOVE', actorId: admin.id });
    expect(sent.find((s) => s.event.type === 'assignment.changed')?.event).toMatchObject({ helperId: nusrat.id, change: 'HELPER_REMOVED' });
    expect((await remove(admin, nusrat.id)).status).toBe(404);
  });

  it('the Lead and the Manager may remove; a member or another Lead may not', async () => {
    await add(imran, nusrat.id);
    await add(imran, sumaiya.id);
    expect((await remove(sumaiya, nusrat.id)).status).toBe(403);
    expect((await remove(otherHead, nusrat.id)).status).toBe(403);
    expect((await remove(imran, nusrat.id)).status).toBe(200);
    expect((await remove(manager, sumaiya.id)).status).toBe(200);
    expect(await helperIds()).toEqual([]);
  });
});
