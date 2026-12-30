import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up, part 3: tickets, QC and member actions on a project with an extra Operation team.
//   - New order not assigned waits on the main team's Lead only.
//   - QC waiting waits on the Lead of the assignee's team (the extra team's Lead for an extra-team member).
//   - The extra team's Lead checks QC and moves the card for their member's order, not for a main-team member's.
//   - An extra-team member posts and sends a Delivery as a main-team member does; a stranger cannot.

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
import { openSystemTicket } from '../../src/modules/Ticket/ticket.service';
import { seesHeld } from '../../src/modules/Work/work.qcgate';
import type { WorkScope } from '../../src/modules/Work/work.access';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MTT-${tag}-${name}`, fullName: `${name} ${tag}`, email: `mtt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let leadMain: U, memberMain: U, leadExtra: U, memberExtra: U, leadOther: U, memberOther: U;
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
  (await prisma.order.create({ data: { projectId, orderKey: `MTT-${tag}-${n}`, orderNumber: `MTT-${tag}-${n}`, kamStatus: 'WIP', assigneeId }, select: { id: true } })).id;
const openQc = (orderId: string) => prisma.ticket.findFirst({ where: { orderId, type: 'QC_WAITING', status: 'OPEN' }, select: ownerSelect });
const post = (as: U, body: object) => request(app).post(`/api/v1/work/projects/${projectId}/items`).set(auth(as.id)).send(body);

beforeAll(async () => {
  [leadMain, memberMain, leadExtra, memberExtra, leadOther, memberOther] = await Promise.all([
    mk('Farhana'), mk('Tanvir'), mk('Sadia'), mk('Arif'), mk('Mahmud'), mk('Rumana'),
  ]);
  const line = await unit('Web line', 'SERVICE_LINE', await dept());
  tMain = await unit('Team Astra', 'TEAM', line);
  tExtra = await unit('Tech Squad Solutions', 'TEAM', line);
  const tOther = await unit('Pixel Forge', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: leadMain.id, unitId: tMain, position: 'HEAD' },
      { userId: memberMain.id, unitId: tMain, position: 'MEMBER' },
      { userId: leadExtra.id, unitId: tExtra, position: 'HEAD' },
      { userId: memberExtra.id, unitId: tExtra, position: 'MEMBER' },
      { userId: leadOther.id, unitId: tOther, position: 'HEAD' },
      { userId: memberOther.id, unitId: tOther, position: 'MEMBER' },
    ],
  });
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `MTT-${tag}`, rowHash: 'h', profileName: `mtt_${tag}`, clientUserId: `Greenleaf ${tag}`, name: `Greenleaf ${tag}`,
        teamId: tMain, serviceLineId: line, status: 'WIP', lastSyncedAt: new Date(),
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
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MTT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ticketIds, orderExtra, orderMain, orderFree, projectId] } }, { actorId: { in: userIds } }] } });
  await prisma.ticketStep.deleteMany({ where: { ticketId: { in: ticketIds } } });
  await prisma.ticket.deleteMany({ where: { projectId } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: projectId }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.workItem.deleteMany({ where: { projectId } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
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
  await prisma.workItem.updateMany({ where: { projectId, qcState: 'PENDING' }, data: { qcState: 'FAILED' } });
  await prisma.order.updateMany({ where: { projectId }, data: { opsStage: 'IN_PROGRESS', stageBeforeWaiting: null } });
});

describe('tickets on a project with an extra Operation team', () => {
  it('"New order not assigned" waits on the main team Lead only', async () => {
    const now = new Date();
    const opened = await prisma.$transaction((tx) => openSystemTicket(tx, { projectId, orderId: orderFree, type: 'NEW_ORDER_UNASSIGNED', openedAt: now, at: now }));
    expect(opened?.owner).toMatchObject({ userIds: [leadMain.id], via: 'OPS_LEAD', teamId: tMain });
    // Even once someone of the extra team holds the order, the ticket stays with the main team's Lead.
    await prisma.order.update({ where: { id: orderFree }, data: { assigneeId: memberExtra.id } });
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: opened!.ticketId }, select: ownerSelect });
    expect((await ownerOf(prisma, t)).userIds).toEqual([leadMain.id]);
    const mine = await request(app).get('/api/v1/tickets/mine').set(auth(leadExtra.id));
    expect(mine.status).toBe(200);
    expect((mine.body.data.tickets as { id: string }[]).map((x) => x.id)).not.toContain(opened!.ticketId);
    await prisma.order.update({ where: { id: orderFree }, data: { assigneeId: null } });
  });

  it('QC waiting on an extra-team member order waits on the extra team Lead', async () => {
    const res = await request(app).post(`/api/v1/work/orders/${orderExtra}/submit-qc`).set(auth(memberExtra.id));
    expect(res.status).toBe(200);
    const t = await openQc(orderExtra);
    expect(t).not.toBeNull();
    expect(await ownerOf(prisma, t!)).toMatchObject({ userIds: [leadExtra.id], via: 'OPS_LEAD', teamId: tExtra });
    expect(await prisma.notification.count({ where: { recipientId: leadExtra.id, type: 'QC_WAITING' } })).toBeGreaterThan(0);
    expect(await prisma.notification.count({ where: { recipientId: leadMain.id, type: 'QC_WAITING' } })).toBe(0);
    const mine = await request(app).get('/api/v1/tickets/mine').set(auth(leadExtra.id));
    expect((mine.body.data.tickets as { id: string }[]).map((x) => x.id)).toContain(t!.id);
    expect(mine.body.data.counts.team).toBeGreaterThanOrEqual(1);
    const main = await request(app).get('/api/v1/tickets/mine').set(auth(leadMain.id));
    expect((main.body.data.tickets as { id: string }[]).map((x) => x.id)).not.toContain(t!.id);
  });

  it('QC waiting on a main-team member order still waits on the main team Lead', async () => {
    expect((await request(app).post(`/api/v1/work/orders/${orderMain}/submit-qc`).set(auth(memberMain.id))).status).toBe(200);
    expect((await ownerOf(prisma, (await openQc(orderMain))!)).userIds).toEqual([leadMain.id]);
  });
});

describe('QC and card moves by the extra team Lead', () => {
  it('checks QC on their member order; the main Lead may too; a stranger may not', async () => {
    await prisma.order.update({ where: { id: orderExtra }, data: { opsStage: 'QC' } });
    expect((await request(app).post(`/api/v1/work/orders/${orderExtra}/send-back`).set(auth(leadOther.id)).send({ notes: 'Fix the footer links' })).status).toBe(403);
    const back = await request(app).post(`/api/v1/work/orders/${orderExtra}/send-back`).set(auth(leadExtra.id)).send({ notes: 'Fix the footer links' });
    expect(back.status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderExtra }, select: { opsStage: true } })).opsStage).toBe('QC_FAILED');
    await prisma.order.update({ where: { id: orderExtra }, data: { opsStage: 'QC' } });
    expect((await request(app).post(`/api/v1/work/orders/${orderExtra}/send-back`).set(auth(leadMain.id)).send({ notes: 'Header is cut on phone' })).status).toBe(200);
  });

  it('cannot check QC on a main-team member order', async () => {
    await prisma.order.update({ where: { id: orderMain }, data: { opsStage: 'QC' } });
    expect((await request(app).post(`/api/v1/work/orders/${orderMain}/send-back`).set(auth(leadExtra.id)).send({ notes: 'Fix it' })).status).toBe(403);
  });

  it('moves the card of their member order only', async () => {
    expect((await request(app).post(`/api/v1/work/orders/${orderExtra}/stage`).set(auth(leadExtra.id)).send({ stage: 'WAITING_ON_SALES' })).status).toBe(200);
    expect((await request(app).post(`/api/v1/work/orders/${orderMain}/stage`).set(auth(leadExtra.id)).send({ stage: 'WAITING_ON_SALES' })).status).toBe(403);
    expect((await request(app).post(`/api/v1/work/orders/${orderExtra}/stage`).set(auth(leadOther.id)).send({ stage: 'IN_PROGRESS' })).status).toBe(403);
  });
});

describe('an extra-team member acts like a main-team member', () => {
  it('posts on their order and sends a Delivery that waits for their Lead', async () => {
    const msg = await post(memberExtra, { kind: 'WORK_UPDATE', body: 'Homepage layout is ready for review', orderId: orderExtra });
    expect(msg.status).toBeLessThan(300);
    const delivery = await post(memberExtra, { kind: 'WORK_UPDATE', updateType: 'DELIVERY', body: 'Final site files are uploaded to the drive', orderId: orderExtra });
    expect(delivery.status).toBeLessThan(300);
    expect((await ownerOf(prisma, (await openQc(orderExtra))!)).userIds).toEqual([leadExtra.id]);
  });

  it('cannot post on another person order; a stranger cannot post at all', async () => {
    expect((await post(memberExtra, { kind: 'WORK_UPDATE', body: 'Taking a look at this one', orderId: orderMain })).status).toBe(403);
    expect([403, 404]).toContain((await post(memberOther, { kind: 'WORK_UPDATE', body: 'Hello from another team', orderId: orderExtra })).status);
  });

  it('sees held messages (and their files) as a main-team member does; a stranger does not', () => {
    const actor = { systemRole: 'USER' } as never;
    const p = { teamId: tMain, salesTeamId: null, extraTeamIds: [tExtra] };
    const scope = (teams: string[]) => ({ opsTeams: new Set(teams), salesTeams: new Set<string>() }) as unknown as WorkScope;
    expect(seesHeld(actor, scope([tMain]), p)).toBe(true);
    expect(seesHeld(actor, scope([tExtra]), p)).toBe(true);
    expect(seesHeld(actor, scope([units[units.length - 1]]), p)).toBe(false);
  });
});
