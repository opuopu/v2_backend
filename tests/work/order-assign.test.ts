import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-292 / ADR 0060 §6.3, Q3: assign and reassign an order. The Ops Lead of the order's team, a Manager above it or
// Super Admin gives the order to one member of that team; open Operation tickets follow; log line, audit row,
// notices and assignment.changed are written.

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
import { ownerOf, ownerSelect } from '../../src/modules/Ticket/ticket.owner';
import { dhakaToday, newOrderTeamId } from '../../src/modules/Work/work.assign';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OA-${tag}-${name}`, fullName: name, email: `oa-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nusrat: U, sumaiya: U, imran: U, manager: U, outsider: U, otherHead: U, lina: U, nadia: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let crafters = '';
let otherOps = '';
let salesTeam = '';
let harbor = '';
let profile = '';
let order = '';
let order2 = '';
const DEADLINE = new Date('2026-12-20T12:00:00.000Z');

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
  [nusrat, sumaiya, imran, manager, outsider, otherHead, lina, nadia, admin, viewer] = await Promise.all([
    mk('Nusrat'), mk('Sumaiya'), mk('Imran'), mk('Manager'), mk('Outsider'), mk('Otherhead'), mk('Lina'), mk('Nadia'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  salesTeam = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  const profileName = `oa_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: salesTeam }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `oa ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `OA-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OA-${tag}-1`, orderNumber: `OA-${tag}-1`, kamStatus: 'WIP', deadlineAt: DEADLINE, startDate: new Date('2026-11-01') }, select: { id: true } })).id;
  order2 = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OA-${tag}-2`, orderNumber: `OA-${tag}-2`, kamStatus: 'WIP', startDate: new Date('2026-12-01') }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order2 } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OA-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: [order, order2] } } });
  await prisma.auditLog.deleteMany({ where: { entity: 'PROFILE', entityId: profile } });
  await prisma.opsOffDay.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.order.updateMany({ where: { projectId: harbor }, data: { assigneeId: null, assignedAt: null, deliveredByTeamId: null, priority: 'MEDIUM', internalDeadlineAt: null, opsStage: 'TODO' } });
  sent.length = 0;
});

const assign = (as: U, orderId: string, body: object) => request(app).post(`/api/v1/work/orders/${orderId}/assign`).set(auth(as.id)).send(body);
const listFor = (as: U, orderId: string) => request(app).get(`/api/v1/work/orders/${orderId}/assign-list`).set(auth(as.id));
const row = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });

describe('T-292 · assign', () => {
  it('the Lead assigns to Nusrat with High priority: order, default internal deadline, log line, audit, notice, event', async () => {
    const res = await assign(imran, order, { assigneeId: nusrat.id, priority: 'HIGH' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('Assigned to Nusrat.');
    const o = await row(order);
    expect(o.assigneeId).toBe(nusrat.id);
    expect(o.priority).toBe('HIGH');
    expect(o.assignedAt).not.toBeNull();
    expect(o.internalDeadlineAt?.toISOString()).toBe(new Date(DEADLINE.getTime() - 86_400_000).toISOString());

    const ev = await prisma.workEvent.findFirstOrThrow({ where: { orderId: order, type: 'ASSIGNED' }, orderBy: { id: 'desc' } });
    expect(ev.actorId).toBe(imran.id);
    expect(ev.meta).toMatchObject({ orderId: order, toUserId: nusrat.id, line: 'Assigned to Nusrat by Imran' });
    expect((ev.meta as Record<string, unknown>).fromUserId).toBeUndefined();

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'ORDER', entityId: order }, orderBy: { id: 'desc' } });
    expect(audit).toMatchObject({ action: 'ASSIGN', actorId: imran.id });

    const n = await prisma.notification.findFirstOrThrow({ where: { recipientId: nusrat.id, type: 'ORDER_ASSIGNED' }, orderBy: { id: 'desc' } });
    expect((n.payload as { text: string }).text).toBe(`Imran assigned you Harbor ${tag} #OA-${tag}-1`);

    const live = sent.find((s) => s.event.type === 'assignment.changed');
    expect(live?.event).toEqual({ type: 'assignment.changed', orderId: order, projectId: harbor, assigneeId: nusrat.id, fromUserId: null, assigneeIds: [nusrat.id], fromUserIds: [] });
    expect(live?.ids).toEqual(expect.arrayContaining([nusrat.id, imran.id]));
  });

  it('an internal deadline sent with the assign is kept', async () => {
    const at = '2026-12-15T06:00:00.000Z';
    const res = await assign(imran, order, { assigneeId: nusrat.id, internalDeadlineAt: at });
    expect(res.status).toBe(200);
    expect((await row(order)).internalDeadlineAt?.toISOString()).toBe(at);
  });

  it('the Operation Manager reassigns: fromUserId, REASSIGN, notice to the old assignee, event to all three, open ticket moves', async () => {
    expect((await assign(imran, order, { assigneeId: nusrat.id })).status).toBe(200);
    const ticket = await prisma.ticket.create({ data: { projectId: harbor, orderId: order, type: 'CLIENT_ISSUE', ownerSide: 'OPERATION', openedById: nadia.id }, select: ownerSelect });
    expect((await ownerOf(prisma, ticket)).userId).toBe(nusrat.id);
    sent.length = 0;

    const res = await assign(manager, order, { assigneeId: sumaiya.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.ticketsMoved).toBe(1);
    expect((await row(order)).assigneeId).toBe(sumaiya.id);

    // Owner is computed: the same ticket row now belongs to Sumaiya.
    const fresh = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id }, select: ownerSelect });
    expect((await ownerOf(prisma, fresh)).userId).toBe(sumaiya.id);

    const ev = await prisma.workEvent.findFirstOrThrow({ where: { orderId: order, type: 'ASSIGNED' }, orderBy: { id: 'desc' } });
    expect(ev.meta).toMatchObject({ fromUserId: nusrat.id, toUserId: sumaiya.id, line: 'Reassigned from Nusrat to Sumaiya by Manager' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'ORDER', entityId: order }, orderBy: { id: 'desc' } });
    expect(audit.action).toBe('REASSIGN');
    const away = await prisma.notification.findFirstOrThrow({ where: { recipientId: nusrat.id, type: 'ORDER_REASSIGNED_AWAY' }, orderBy: { id: 'desc' } });
    expect((away.payload as { text: string }).text).toBe(`Harbor ${tag} #OA-${tag}-1 was given to Sumaiya`);
    expect(await prisma.notification.count({ where: { recipientId: sumaiya.id, type: 'ORDER_ASSIGNED' } })).toBeGreaterThan(0);

    const live = sent.find((s) => s.event.type === 'assignment.changed');
    expect(live?.event).toMatchObject({ orderId: order, assigneeId: sumaiya.id, fromUserId: nusrat.id });
    expect(live?.ids).toEqual(expect.arrayContaining([sumaiya.id, nusrat.id, imran.id]));
  });

  it('Super Admin may assign', async () => {
    expect((await assign(admin, order, { assigneeId: sumaiya.id })).status).toBe(200);
  });

  it('refused for an Ops member, a Lead of another team, Sales roles and Viewer', async () => {
    for (const who of [nusrat, otherHead, outsider, lina, nadia, viewer]) {
      const res = await assign(who, order, { assigneeId: sumaiya.id });
      expect(res.status, `user ${who.id}`).toBe(403);
      expect((await listFor(who, order)).status).toBe(403);
    }
    expect((await row(order)).assigneeId).toBeNull();
  });

  it('the assignee must be in the team', async () => {
    const res = await assign(imran, order, { assigneeId: outsider.id });
    expect(res.status).toBe(422);
    expect((await row(order)).assigneeId).toBeNull();
  });

  it('the team is Delivered By, not the project team, when the order names one', async () => {
    await prisma.order.update({ where: { id: order }, data: { deliveredByTeamId: otherOps } });
    expect((await assign(imran, order, { assigneeId: nusrat.id })).status).toBe(403);
    expect((await assign(otherHead, order, { assigneeId: outsider.id })).status).toBe(200);
  });

  it('the same person again and a cancelled order are refused; a delivered order still takes a member (ADR 0136)', async () => {
    expect((await assign(imran, order, { assigneeId: nusrat.id })).status).toBe(200);
    expect((await assign(imran, order, { assigneeId: nusrat.id })).status).toBe(409);
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'DONE' } });
    expect((await assign(imran, order, { assigneeId: sumaiya.id })).status).toBe(200);
    const kam = (await prisma.order.findUniqueOrThrow({ where: { id: order }, select: { kamStatus: true } })).kamStatus;
    await prisma.order.update({ where: { id: order }, data: { kamStatus: 'CANCELLED' } });
    try {
      expect((await assign(imran, order, { assigneeId: nusrat.id })).status).toBe(409);
    } finally {
      await prisma.order.update({ where: { id: order }, data: { kamStatus: kam } });
    }
  });
});

describe('T-292 · assign list and suggestion', () => {
  it('lists members with active orders and Off today; suggests the last assignee for the same team only', async () => {
    expect((await assign(imran, order, { assigneeId: nusrat.id })).status).toBe(200);
    await prisma.opsOffDay.create({ data: { userId: sumaiya.id, day: dhakaToday(), setById: imran.id } });

    const res = await listFor(imran, order2);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const members = res.body.data.members as { id: string; activeOrders: number; offToday: boolean; line: string }[];
    expect(members.map((m) => m.id)).toEqual(expect.arrayContaining([nusrat.id, sumaiya.id, imran.id]));
    expect(members.find((m) => m.id === nusrat.id)).toMatchObject({ activeOrders: 1, offToday: false, line: 'Nusrat · 1 active orders' });
    expect(members.find((m) => m.id === sumaiya.id)).toMatchObject({ activeOrders: 0, offToday: true });
    expect(res.body.data.suggestion).toEqual({ userId: nusrat.id, name: 'Nusrat', label: 'Assign to Nusrat' });

    // Off today does not block an assign.
    expect((await assign(imran, order2, { assigneeId: sumaiya.id })).status).toBe(200);
    await prisma.order.update({ where: { id: order2 }, data: { assigneeId: null } });

    // The new order on another team: no suggestion.
    await prisma.order.update({ where: { id: order2 }, data: { deliveredByTeamId: otherOps } });
    const other = await listFor(otherHead, order2);
    expect(other.status).toBe(200);
    expect(other.body.data.suggestion).toBeNull();
    await prisma.opsOffDay.deleteMany({ where: { userId: sumaiya.id } });
  });
});

describe('T-292 · team of a new order and the default Ops team', () => {
  it('Delivered By wins, else the profile default', async () => {
    await prisma.profile.update({ where: { id: profile }, data: { defaultOpsTeamId: otherOps } });
    expect(await newOrderTeamId(prisma, profile, crafters)).toBe(crafters);
    expect(await newOrderTeamId(prisma, profile, null)).toBe(otherOps);
    expect(await newOrderTeamId(prisma, null, null)).toBeNull();
    await prisma.profile.update({ where: { id: profile }, data: { defaultOpsTeamId: null } });
  });

  it('Super Admin and Managers set it; others are refused; only an Ops team', async () => {
    const put = (as: U, teamId: string | null) => request(app).patch(`/api/v1/profiles/${profile}/default-ops-team`).set(auth(as.id)).send({ teamId });
    for (const who of [nadia, nusrat, imran, viewer]) expect((await put(who, crafters)).status).toBe(403);
    expect((await put(admin, salesTeam)).status).toBe(422);
    expect((await put(manager, crafters)).status).toBe(200);
    expect((await prisma.profile.findUniqueOrThrow({ where: { id: profile } })).defaultOpsTeamId).toBe(crafters);
    expect(await prisma.auditLog.count({ where: { entity: 'PROFILE', entityId: profile, action: 'UPDATE' } })).toBe(1);
    expect((await put(admin, null)).status).toBe(200);
  });
});
