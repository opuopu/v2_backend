import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up (2026-12-30): an escalation about one person's order goes to the Operation Manager of that
// person's team's service line. With nobody assigned (project level) it stays with the main team's line.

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
import { ownerOf, ownerSelect } from '../../src/modules/Ticket/ticket.owner';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MTE-${tag}-${name}`, fullName: `${name} ${tag}`, email: `mte-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let managerWeb: U, managerDesign: U, leadMain: U, memberMain: U, leadExtra: U, memberExtra: U;
const units: string[] = [];
let tMain = '';
let tExtra = '';
let projectId = '';
let orderExtra = '';
let orderMain = '';
let orderFree = '';

const dept = async () => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const mkOrder = async (n: number, assigneeId: string | null) =>
  (await prisma.order.create({ data: { projectId, orderKey: `MTE-${tag}-${n}`, orderNumber: `MTE-${tag}-${n}`, kamStatus: 'WIP', assigneeId }, select: { id: true } })).id;
const escalate = (orderId: string) => request(app).post(`/api/v1/work/orders/${orderId}/escalate`).set(auth(leadMain.id)).send({ note: 'Client is waiting since Monday' });
const mineIds = async (u: U) => ((await request(app).get('/api/v1/tickets/mine').set(auth(u.id))).body.data.tickets as { id: string }[]).map((t) => t.id);

beforeAll(async () => {
  [managerWeb, managerDesign, leadMain, memberMain, leadExtra, memberExtra] = await Promise.all([
    mk('Kamrul'), mk('Nasrin'), mk('Farhana'), mk('Tanvir'), mk('Sadia'), mk('Arif'),
  ]);
  const d = await dept();
  const web = await unit('Web line', 'SERVICE_LINE', d);
  const design = await unit('Design line', 'SERVICE_LINE', d);
  tMain = await unit('Team Astra', 'TEAM', web);
  tExtra = await unit('Tech Squad Solutions', 'TEAM', design);
  await prisma.membership.createMany({
    data: [
      { userId: managerWeb.id, unitId: web, position: 'HEAD' },
      { userId: managerDesign.id, unitId: design, position: 'HEAD' },
      { userId: leadMain.id, unitId: tMain, position: 'HEAD' },
      { userId: memberMain.id, unitId: tMain, position: 'MEMBER' },
      { userId: leadExtra.id, unitId: tExtra, position: 'HEAD' },
      { userId: memberExtra.id, unitId: tExtra, position: 'MEMBER' },
    ],
  });
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `MTE-${tag}`, rowHash: 'h', profileName: `mte_${tag}`, clientUserId: `Riverside ${tag}`, name: `Riverside ${tag}`,
        teamId: tMain, serviceLineId: web, status: 'WIP', lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await prisma.projectExtraTeam.create({ data: { projectId, teamId: tExtra } });
  orderExtra = await mkOrder(1, memberExtra.id);
  orderMain = await mkOrder(2, memberMain.id);
  orderFree = await mkOrder(3, null);
  await prisma.project.update({ where: { id: projectId }, data: { currentOrderId: orderExtra } });
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MTE-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ticketIds, orderExtra, orderMain, orderFree, projectId] } }, { actorId: { in: userIds } }] } });
  await prisma.ticketStep.deleteMany({ where: { ticketId: { in: ticketIds } } });
  await prisma.ticket.deleteMany({ where: { projectId } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: projectId }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.workItem.deleteMany({ where: { projectId } });
  await prisma.order.deleteMany({ where: { projectId } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.ticket.updateMany({ where: { projectId, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
});

describe('escalation routing with an extra team in another service line', () => {
  it('an extra-team member order goes to the Manager of that team line, not the main line', async () => {
    const res = await escalate(orderExtra);
    expect(res.status).toBe(201);
    expect(res.body.data.managerId).toBe(managerDesign.id);
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: res.body.data.ticketId }, select: ownerSelect });
    expect(await ownerOf(prisma, t)).toMatchObject({ userIds: [managerDesign.id], via: 'OPS_MANAGER', teamId: tExtra });
    expect(await mineIds(managerDesign)).toContain(t.id);
    expect(await mineIds(managerWeb)).not.toContain(t.id);
    // The Manager's dashboard box lists it for the extra team, and only that Manager may answer it.
    const dash = await request(app).get('/api/v1/work/dashboard').set(auth(managerDesign.id));
    expect(dash.status).toBe(200);
    const row = (dash.body.data.oversight?.escalations as { id: string; teamId: string; canAnswer: boolean }[] | undefined)?.find((e) => e.id === t.id);
    expect(row).toMatchObject({ teamId: tExtra, canAnswer: true });
    const webDash = await request(app).get('/api/v1/work/dashboard').set(auth(managerWeb.id));
    expect(((webDash.body.data.oversight?.escalations ?? []) as { id: string }[]).map((e) => e.id)).not.toContain(t.id);
    expect((await request(app).post(`/api/v1/tickets/${t.id}/resolve`).set(auth(managerWeb.id))).status).toBe(403);
  });

  it('an order with no assignee (project level) goes to the main team line Manager', async () => {
    const res = await escalate(orderFree);
    expect(res.status).toBe(201);
    expect(res.body.data.managerId).toBe(managerWeb.id);
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: res.body.data.ticketId }, select: ownerSelect });
    expect(await ownerOf(prisma, t)).toMatchObject({ userIds: [managerWeb.id], teamId: tMain });
  });

  it('a main-team member order goes to the main line Manager', async () => {
    const res = await escalate(orderMain);
    expect(res.status).toBe(201);
    expect(res.body.data.managerId).toBe(managerWeb.id);
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: res.body.data.ticketId }, select: ownerSelect });
    expect(await mineIds(managerWeb)).toContain(t.id);
    expect(await mineIds(managerDesign)).not.toContain(t.id);
  });
});
