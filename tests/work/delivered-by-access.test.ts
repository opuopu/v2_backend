import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// A project whose own Operation team (A) differs from its current order's Delivered By team (B). My tickets lists the
// thread for team B (the board rule), so team B's Lead, Manager and assignee must be able to open it; team A keeps
// access; an unrelated team and a non-assigned member of B do not get it.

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

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `DB-${tag}-${name}`, fullName: name, email: `db-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const users: Record<string, U> = {};
const units: string[] = [];
let projectId = '';
let sourceId = '';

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

beforeAll(async () => {
  for (const n of ['LeadA', 'LeadB', 'ManagerB', 'AssigneeB', 'OtherB', 'LeadC', 'Admin']) users[n] = await mk(n, n === 'Admin' ? { systemRole: 'SUPER_ADMIN' } : {});
  const d = await dept();
  const lineA = await unit('Line A', 'SERVICE_LINE', d);
  const lineB = await unit('Line B', 'SERVICE_LINE', d);
  const teamA = await unit('Team A', 'TEAM', lineA);
  const teamB = await unit('Team B', 'TEAM', lineB);
  const teamC = await unit('Team C', 'TEAM', lineA);
  await prisma.membership.createMany({
    data: [
      { userId: users.LeadA.id, unitId: teamA, position: 'HEAD' },
      { userId: users.LeadB.id, unitId: teamB, position: 'HEAD' },
      { userId: users.ManagerB.id, unitId: lineB, position: 'HEAD' },
      { userId: users.AssigneeB.id, unitId: teamB },
      { userId: users.OtherB.id, unitId: teamB },
      { userId: users.LeadC.id, unitId: teamC, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `db ${tag}`, createdById: users.Admin.id },
      select: { id: true },
    })
  ).id;
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `DB-${tag}`, sourceId, rowHash: 'h', profileName: `db_${tag}`, clientUserId: `c ${tag}`, name: `p ${tag}`,
        deliveredBy: 'x', teamId: teamA, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  const order = await prisma.order.create({
    data: { projectId, orderKey: `DB-${tag}`, orderNumber: `DB-${tag}`, kamStatus: 'WIP', deliveredByTeamId: teamB, assigneeId: users.AssigneeB.id, opsStage: 'IN_PROGRESS', priority: 'MEDIUM' },
    select: { id: true },
  });
  await prisma.project.update({ where: { id: projectId }, data: { currentOrderId: order.id } });
});

afterAll(async () => {
  const userIds = Object.values(users).map((u) => u.id);
  await prisma.project.updateMany({ where: { id: projectId }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.workItem.deleteMany({ where: { projectId } });
  await prisma.order.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const open = (as: string) => request(app).get(`/api/v1/work/projects/${projectId}?peek=1`).set(auth(users[as].id));

describe('Opening a project by its Delivered By team', () => {
  it.each(['LeadB', 'ManagerB', 'AssigneeB', 'LeadA'])('%s can open it', async (who) => {
    expect((await open(who)).status).toBe(200);
  });

  it.each(['LeadC', 'OtherB'])('%s cannot', async (who) => {
    expect((await open(who)).status).toBe(404);
  });
});
