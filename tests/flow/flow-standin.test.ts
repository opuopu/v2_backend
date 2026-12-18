import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0102: a member standing in for their team's away Leader opens the team's projects (the order header, the
// conversation, the orders) while a lead_backups row covers today, and loses them when the cover ends. Only that team.
// Real database; assertions look only at this file's rows.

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
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `FS-${tag}-${name}`, fullName: `${name} ${tag}`, email: `fs-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });
const get = (who: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(who.id));

const DAY = 24 * 3600_000;
/** A day in Asia/Dhaka, as the date column stores it. */
const dhaka = (offsetDays: number) => new Date(`${new Date(Date.now() + 6 * 3600_000 + offsetDays * DAY).toISOString().slice(0, 10)}T00:00:00.000Z`);
let lead: U, backup: U, other: U, farLead: U;
const units: string[] = [];
let t1 = '', t2 = '', mine = '', far = '', mineOrder = '', backupId = '';

const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const project = async (name: string, teamId: string) => {
  const id = (await prisma.project.create({ data: { orderNumber: `FS-${tag}-${name}`, rowHash: 'h', profileName: `fs_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`, teamId, status: 'WIP', lastSyncedAt: new Date() }, select: { id: true } })).id;
  const order = await prisma.order.create({ data: { projectId: id, orderKey: `FS-${tag}-${name}`, orderNumber: `FS-${tag}-${name}`, kamStatus: 'WIP', deliveredByTeamId: teamId, opsStage: 'TODO', deadlineAt: new Date(Date.now() + 5 * DAY) }, select: { id: true } });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  return { id, orderId: order.id };
};
const cover = (from: number, to: number) => prisma.leadBackup.update({ where: { id: backupId }, data: { awayFrom: dhaka(from), awayTo: dhaka(to) } });
const opens = async (who: U, projectId: string) => [(await get(who, `/work/projects/${projectId}`)).status, (await get(who, `/flow/projects/${projectId}`)).status, (await get(who, `/work/projects/${projectId}/orders`)).status];
const listed = async (who: U) => ((await get(who, `/flow/orders?tab=all&q=${tag}`)).body.data as { projectId: string }[]).map((r) => r.projectId);

beforeAll(async () => {
  [lead, backup, other, farLead] = await Promise.all([mk('Lead'), mk('Backup'), mk('Other'), mk('Farlead')]);
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  const ops = found?.id ?? (await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  if (!found) units.push(ops);
  const line = await unit('Stand line', 'SERVICE_LINE', ops);
  t1 = await unit('Stand team', 'TEAM', line);
  t2 = await unit('Stand far team', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: lead.id, unitId: t1, position: 'HEAD' },
      { userId: backup.id, unitId: t1 },
      { userId: other.id, unitId: t1 },
      { userId: farLead.id, unitId: t2, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  ({ id: mine, orderId: mineOrder } = await project('mine', t1));
  ({ id: far } = await project('far', t2));
  // The cover starts out as yesterday's: over.
  backupId = (await prisma.leadBackup.create({ data: { teamId: t1, leadId: lead.id, backupUserId: backup.id, awayFrom: dhaka(-1), awayTo: dhaka(-1), createdById: lead.id }, select: { id: true } })).id;
});

afterAll(async () => {
  const ids = [mine, far];
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `FS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.leadBackup.deleteMany({ where: { teamId: { in: [t1, t2] } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('a member standing in for the away Leader', () => {
  it("yesterday's cover opens nothing", async () => {
    expect(await opens(backup, mine)).toEqual([404, 404, 404]);
    expect(await listed(backup)).toEqual([]);
    expect((await get(backup, '/flow/overview')).body.data.role).toBe('OPS_MEMBER');
  });

  it('a cover over today opens the team’s projects, as the Leader has them', async () => {
    await cover(-1, 1);
    expect(await opens(backup, mine)).toEqual([200, 200, 200]);
    expect(await opens(lead, mine)).toEqual([200, 200, 200]);
    expect(await listed(backup)).toEqual([mine]);
    const o = (await get(backup, '/flow/overview')).body.data;
    expect(o.role).toBe('OPS_LEADER');
    expect(o.counts.needsMember).toBe(1);
    expect(o.assignMember.map((c: { orderId: string }) => c.orderId)).toEqual([mineOrder]);
    expect((await get(backup, `/flow/projects/${mine}`)).body.data.can).toMatchObject({ assignMember: true, assignTeam: false });
  });

  it('never another team, and never someone who is not the backup', async () => {
    expect(await opens(backup, far)).toEqual([404, 404, 404]);
    expect(await opens(other, mine)).toEqual([404, 404, 404]);
    expect(await listed(other)).toEqual([]);
    expect(await opens(farLead, mine)).toEqual([404, 404, 404]);
  });

  it('the access ends with the cover', async () => {
    await cover(-3, -1);
    expect(await opens(backup, mine)).toEqual([404, 404, 404]);
    expect(await listed(backup)).toEqual([]);
    await cover(1, 2);
    expect(await opens(backup, mine)).toEqual([404, 404, 404]);
  });
});
