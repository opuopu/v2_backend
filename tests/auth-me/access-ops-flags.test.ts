import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The canUseOpsDesk and isOpsMember flags on GET /auth/me/access equal the routes' own checks:
// flag true exactly when GET /work/ops-desk (or GET /work/my-tasks) answers 200.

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
import { dhakaDay } from '../../src/modules/Ticket/ticket.owner';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OF-${tag}-${name}`, fullName: name, email: `of-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const units: string[] = [];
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

const people: Record<string, U> = {};
let opsTeam = '';

beforeAll(async () => {
  for (const name of ['Member', 'Lead', 'Backup', 'Manager', 'Sales']) people[name] = await mk(name);
  people.Admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  people.Viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  opsTeam = await unit('Ops team', 'TEAM', opsLine);
  const viewerTeam = await unit('Viewer team', 'TEAM', opsLine);
  const salesTeam = await unit('Sales team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: people.Member.id, unitId: opsTeam },
      { userId: people.Lead.id, unitId: opsTeam, position: 'HEAD' },
      { userId: people.Backup.id, unitId: opsTeam },
      { userId: people.Manager.id, unitId: opsLine, position: 'MANAGER' },
      { userId: people.Sales.id, unitId: salesTeam },
      { userId: people.Viewer.id, unitId: viewerTeam, position: 'HEAD' },
    ],
  });
  const today = dhakaDay(new Date());
  await prisma.leadBackup.create({
    data: { teamId: opsTeam, leadId: people.Lead.id, backupUserId: people.Backup.id, awayFrom: today, awayTo: today, createdById: people.Lead.id },
  });
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = Object.values(people).map((u) => u.id);
  await prisma.leadBackup.deleteMany({ where: { teamId: opsTeam } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));

describe('GET /auth/me/access · canUseOpsDesk and isOpsMember match the routes', () => {
  it.each(['Member', 'Lead', 'Backup', 'Manager', 'Sales', 'Admin', 'Viewer'])('%s', async (name) => {
    const who = people[name];
    const access = await get(who, '/auth/me/access');
    expect(access.status).toBe(200);
    const c = access.body.data.capabilities;
    expect(typeof c.canUseOpsDesk).toBe('boolean');
    expect(typeof c.isOpsMember).toBe('boolean');
    const desk = await get(who, '/work/ops-desk');
    const tasks = await get(who, '/work/my-tasks');
    expect([200, 403]).toContain(desk.status);
    expect([200, 403]).toContain(tasks.status);
    expect(c.canUseOpsDesk).toBe(desk.status === 200);
    expect(c.isOpsMember).toBe(tasks.status === 200);
  });

  it('gives the expected answers per role', async () => {
    const flags = async (name: string) => {
      const c = (await get(people[name], '/auth/me/access')).body.data.capabilities;
      return [c.canUseOpsDesk, c.isOpsMember];
    };
    expect(await flags('Member')).toEqual([false, true]);
    expect(await flags('Lead')).toEqual([true, true]);
    expect(await flags('Backup')).toEqual([true, true]);
    expect(await flags('Sales')).toEqual([false, false]);
    expect((await flags('Admin'))[0]).toBe(true);
  });
});
