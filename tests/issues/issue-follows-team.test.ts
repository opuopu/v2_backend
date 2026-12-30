import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-414 / ADR 0130: when an order goes to another team, its issues take the new team and service line, so the
// new line's Manager and team see it and get its status changes, and the old line's Manager and team do not.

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

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `IFT-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ift-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let admin: U, sales: U, mgrA: U, mgrB: U, leadA: U, leadB: U;
const units: string[] = [];
const projects: string[] = [];
let lineA = '', lineB = '', tA = '', tB = '';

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

/** A project of team A with the given orders, and an issue on the first one. */
const setup = async (name: string, orderCount: number) => {
  const id = (
    await prisma.project.create({
      data: { orderNumber: `IFT-${tag}-${name}`, rowHash: 'h', profileName: `ift_${name}_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`, teamId: tA, serviceLineId: lineA, status: 'WIP', lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
  projects.push(id);
  const orderIds: string[] = [];
  for (let i = 0; i < orderCount; i++) {
    const key = i === 0 ? `IFT-${tag}-${name}` : `IFT-${tag}-${name}-${i}`;
    orderIds.push((await prisma.order.create({ data: { projectId: id, orderKey: key, orderNumber: key, kamStatus: 'WIP', deliveredByTeamId: tA, deadlineAt: new Date(Date.now() + 10 * 86_400_000) }, select: { id: true } })).id);
  }
  await prisma.project.update({ where: { id }, data: { currentOrderId: orderIds[0] } });
  const issue = await prisma.issueEntry.create({
    data: { orderNumber: `IFT-${tag}-${name}`, projectId: id, clientName: `${name} ${tag}`, summary: `Issue ${tag}`, serviceLineId: lineA, teamId: tA, createdById: sales.id },
    select: { id: true },
  });
  return { projectId: id, orderId: orderIds[0], issueId: issue.id };
};

const giveTo = (orderId: string, teamId: string) => request(app).post(`/api/v1/flow/orders/${orderId}/team`).set(auth(admin.id)).send({ teamId, confirmMainChange: true });

const statusChange = async (issueId: string) => {
  const row = await prisma.issueEntry.findUniqueOrThrow({ where: { id: issueId }, select: { version: true } });
  const res = await request(app).post(`/api/v1/issues/${issueId}/status`).set(auth(admin.id)).send({ status: 'WIP', note: 'Started', version: row.version, attachments: [] });
  expect(res.status).toBe(200);
  const sent = await prisma.notification.findMany({ where: { type: 'ISSUE_STATUS_CHANGED', payload: { path: ['issueId'], equals: issueId } }, select: { recipientId: true } });
  return sent.map((s) => s.recipientId);
};

/** Who may open the issue: the new line's Manager may, the old line's Manager and team may not. */
const opens = async (who: U, issueId: string) => (await request(app).get(`/api/v1/issues/${issueId}`).set(auth(who.id))).status;
const routedToB = async (issueId: string) => {
  expect(await opens(mgrB, issueId)).toBe(200);
  expect(await opens(leadB, issueId)).toBe(200);
  expect(await opens(mgrA, issueId)).toBe(404);
  expect(await opens(leadA, issueId)).toBe(404);
  const told = await statusChange(issueId);
  expect(told).toContain(leadB.id);
  expect(told).not.toContain(mgrA.id);
  expect(told).not.toContain(leadA.id);
};

const listedFor = async (teamId: string) => {
  const res = await request(app).get('/api/v1/work/issues').query({ filter: 'all', limit: '20', teamIds: teamId }).set(auth(admin.id));
  expect(res.status).toBe(200);
  return (res.body.data.items as { id: string }[]).map((i) => i.id);
};

beforeAll(async () => {
  [admin, sales, mgrA, mgrB, leadA, leadB] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Sales'), mk('MgrA'), mk('MgrB'), mk('LeadA'), mk('LeadB')]);
  const ops = await dept('OPERATION');
  lineA = await unit('IFT line A', 'SERVICE_LINE', ops);
  lineB = await unit('IFT line B', 'SERVICE_LINE', ops);
  tA = await unit('IFT team A', 'TEAM', lineA);
  tB = await unit('IFT team B', 'TEAM', lineB);
  await prisma.membership.createMany({
    data: [
      { userId: mgrA.id, unitId: lineA, position: 'HEAD' },
      { userId: mgrB.id, unitId: lineB, position: 'HEAD' },
      { userId: leadA.id, unitId: tA, position: 'HEAD' },
      { userId: leadB.id, unitId: tB, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `IFT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { OR: [{ id: { in: projects } }, { clientUserId: { endsWith: ` ${tag}` } }] }, select: { id: true } })).map((p) => p.id);
  await prisma.issueEntry.deleteMany({ where: { createdById: { in: userIds } } });
  await prisma.threadTurn.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workProjectRead.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: ids } }] } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('issues follow their order to a new team', () => {
  it('the thread itself goes to team B: the issue takes team B and line B', async () => {
    const { orderId, issueId } = await setup('alone', 1);
    expect(await listedFor(tA)).toContain(issueId);
    expect((await giveTo(orderId, tB)).status).toBe(200);

    expect(await prisma.issueEntry.findUniqueOrThrow({ where: { id: issueId }, select: { teamId: true, serviceLineId: true } })).toEqual({ teamId: tB, serviceLineId: lineB });
    await routedToB(issueId);
    expect(await listedFor(tB)).toContain(issueId);
    expect(await listedFor(tA)).not.toContain(issueId);
  });

  it('one order of several leaves for a new thread of team B: its issue goes along with team B and line B', async () => {
    const { projectId, orderId, issueId } = await setup('split', 2);
    expect((await giveTo(orderId, tB)).status).toBe(200);

    const row = await prisma.issueEntry.findUniqueOrThrow({ where: { id: issueId }, select: { projectId: true, teamId: true, serviceLineId: true } });
    expect(row.projectId).not.toBe(projectId);
    expect(row).toMatchObject({ teamId: tB, serviceLineId: lineB });
    projects.push(row.projectId as string);
    await routedToB(issueId);
    expect(await listedFor(tB)).toContain(issueId);
  });

  it('a stale row still routes by the project: notifications follow the project’s current team', async () => {
    const { issueId } = await setup('stale', 1);
    // A row left behind by an older team change, before this fix.
    await prisma.project.updateMany({ where: { id: projects[projects.length - 1] }, data: { teamId: tB, serviceLineId: lineB } });
    await routedToB(issueId);
  });
});
