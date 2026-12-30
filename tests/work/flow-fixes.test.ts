import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0070 §8: every order a Request info put in Waiting on Sales goes back when the turn leaves Sales. A Lead's move out
// of QC or Delivery requested closes the QC waiting or Request delivery ticket and rejects a message held for QC.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => true }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { openOrderTicket } from '../../src/modules/Ticket/ticket.service';
import { moveTurn } from '../../src/modules/Work/work.turn';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `FF-${tag}-${name}`, fullName: name, email: `ff-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const DAY = 24 * 3600_000;
let imran: U, rafi: U, nadia: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const shifts: string[] = [];
let crafters = '';
let salesTeam = '';
let sourceId = '';
let prof = '';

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
const project = async (name: string, orderNames: string[]) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `FF-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `ff_${tag}`, profileId: prof, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: crafters, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  for (const n of orderNames) {
    orders[n] = (
      await prisma.order.create({
        data: {
          projectId: id, orderKey: `FF-${tag}-${n}`, orderNumber: n, kamStatus: 'WIP', deliveredByTeamId: crafters, assigneeId: rafi.id, assignedAt: new Date(Date.now() - DAY),
          checklistConfirmedAt: new Date(Date.now() - DAY), opsStage: 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: new Date(Date.now() + 5 * DAY), lastLogAt: new Date(),
        },
        select: { id: true },
      })
    ).id;
  }
  await prisma.project.update({ where: { id }, data: { currentOrderId: orders[orderNames[0]] } });
};

beforeAll(async () => {
  [imran, rafi, nadia, admin] = await Promise.all([mk('Imran'), mk('Rafi'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rafi.id, unitId: crafters },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ff ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  prof = (await prisma.profile.create({ data: { name: `ff_p_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  shifts.push(await holdProfile(prisma, nadia.id, prof));
  await project('Asks', ['A1', 'A2']);
  await project('Closes', ['C1', 'C2']);
  await project('Moves', ['M1']);
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `FF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ticketIds, ...ids, ...Object.values(orders)] } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: userIds } }, { projectId: { in: ids } }] } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.conversation.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await dropHolds(prisma, userIds, shifts);
  await prisma.profile.deleteMany({ where: { id: prof } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const stageOf = async (n: string) => (await prisma.order.findUniqueOrThrow({ where: { id: orders[n] }, select: { opsStage: true } })).opsStage;
/** A post and the turn move it makes, as the posting transaction does. */
const posted = async (name: string, side: 'OPERATION' | 'SALES', kind: 'ASK_FEEDBACK' | 'CLIENT_MESSAGE', at: Date, orderId: string | null = null) => {
  const out = await prisma.$transaction(async (tx) => {
    const item = await tx.workItem.create({
      data: { projectId: projects[name], orderId, kind, fromSide: side, body: 'Which colour for the header?', status: 'NEW', createdById: side === 'OPERATION' ? rafi.id : nadia.id, createdAt: at },
      select: { id: true },
    });
    return moveTurn(tx, { projectId: projects[name], side, itemId: item.id, kind, orderId, actorId: side === 'OPERATION' ? rafi.id : nadia.id, at });
  });
  for (const a of out) await a.publish();
};

describe('ADR 0070 §8 · two Request info posts in one waiting period', () => {
  it('a Sales reply sends both orders back, not only the last one', async () => {
    const t = Date.now() - 60_000;
    await posted('Asks', 'OPERATION', 'ASK_FEEDBACK', new Date(t), orders.A1);
    await posted('Asks', 'OPERATION', 'ASK_FEEDBACK', new Date(t + 1000), orders.A2);
    expect(await stageOf('A1')).toBe('WAITING_ON_SALES');
    expect(await stageOf('A2')).toBe('WAITING_ON_SALES');
    await posted('Asks', 'SALES', 'CLIENT_MESSAGE', new Date(t + 2000));
    expect(await stageOf('A1')).toBe('IN_PROGRESS');
    expect(await stageOf('A2')).toBe('IN_PROGRESS');
  });

  it('Close sends both orders back too', async () => {
    const t = Date.now() - 60_000;
    await posted('Closes', 'OPERATION', 'ASK_FEEDBACK', new Date(t), orders.C1);
    await posted('Closes', 'OPERATION', 'ASK_FEEDBACK', new Date(t + 1000), orders.C2);
    expect(await stageOf('C1')).toBe('WAITING_ON_SALES');
    const res = await request(app).post(`/api/v1/work/projects/${projects.Closes}/turn`).set(auth(nadia.id)).send({ action: 'CLEAR' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stageOf('C1')).toBe('IN_PROGRESS');
    expect(await stageOf('C2')).toBe('IN_PROGRESS');
  });
});

describe('a Lead moves a card out of QC or Delivery requested', () => {
  const move = (stage: string) => request(app).post(`/api/v1/work/orders/${orders.M1}/stage`).set(auth(imran.id)).send({ stage });
  const ticketOf = (type: 'QC_WAITING' | 'REQUEST_DELIVERY') => prisma.ticket.findFirstOrThrow({ where: { orderId: orders.M1, type }, orderBy: { openedAt: 'desc' }, select: { status: true } });

  it('out of QC: the QC waiting ticket closes and the held Delivery is rejected', async () => {
    await prisma.order.update({ where: { id: orders.M1 }, data: { opsStage: 'QC' } });
    const held = await prisma.workItem.create({
      data: { projectId: projects.Moves, orderId: orders.M1, kind: 'WORK_UPDATE', updateType: 'DELIVERY', fromSide: 'OPERATION', body: 'Final files attached', qcState: 'PENDING', createdById: rafi.id },
      select: { id: true },
    });
    const opened = await prisma.$transaction((tx) => openOrderTicket(tx, { projectId: projects.Moves, orderId: orders.M1, type: 'QC_WAITING', actorId: rafi.id, at: new Date() }));
    await opened.publish();
    const res = await move('IN_PROGRESS');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await ticketOf('QC_WAITING')).status).not.toBe('OPEN');
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: held.id }, select: { qcState: true, qcById: true } })).toEqual({ qcState: 'FAILED', qcById: imran.id });
  });

  it('out of Delivery requested: the Request delivery ticket closes', async () => {
    await prisma.order.update({ where: { id: orders.M1 }, data: { opsStage: 'DELIVERY_REQUESTED' } });
    const opened = await prisma.$transaction((tx) => openOrderTicket(tx, { projectId: projects.Moves, orderId: orders.M1, type: 'REQUEST_DELIVERY', actorId: imran.id, at: new Date() }));
    await opened.publish();
    const res = await move('REVISION');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await ticketOf('REQUEST_DELIVERY')).status).not.toBe('OPEN');
  });
});
