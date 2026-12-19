import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0102 §21: the open issues reminder. Who gets it, with which numbers, and that a second run tells nobody twice.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ personalChannel: (id: string) => `personal:${id}`, broadcast: async () => undefined, broadcastStrict: async () => undefined, onlineUsers: async () => [], disconnect: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { getJobs } from '../../src/jobs/registry';
import { reminderText, runIssueReminder } from '../../src/modules/Issue/issue.reminder';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `IR-${tag}-${name}`, fullName: name, email: `ir-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });
let rakib: U, sumi: U, lead: U, other: U, lina: U, mina: U, admin: U;
let mine = '', theirs = '', old = '', profileId = '', sourceId = '';
const units: string[] = [];
let lineId = '';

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
const raise = (projectId: string, status: 'OPEN' | 'WIP' | 'RESOLVED') =>
  prisma.issueEntry.create({ data: { orderNumber: `IR-${tag}`, projectId, clientName: tag, profileName: tag, serviceLineId: lineId, summary: 's', status, createdById: lina.id } });

beforeAll(async () => {
  [rakib, sumi, lead, other, lina, mina, admin] = await Promise.all([mk('Rakib'), mk('Sumi'), mk('Lead'), mk('Other'), mk('Lina'), mk('Mina'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const line = await unit('Line', 'SERVICE_LINE', await dept('OPERATION'));
  lineId = line;
  const team = await unit('Team', 'TEAM', line);
  const otherTeam = await unit('Other team', 'TEAM', line);
  const sales = await unit('Sales', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: team },
      { userId: sumi.id, unitId: team },
      { userId: lead.id, unitId: team, position: 'HEAD' },
      { userId: other.id, unitId: otherTeam, position: 'HEAD' },
      { userId: lina.id, unitId: sales, position: 'HEAD' },
      { userId: mina.id, unitId: sales },
    ],
  });
  invalidateOrgTree();
  const profileName = `ir_${tag}`;
  profileId = (await prisma.profile.create({ data: { name: profileName, salesTeamId: sales }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ir ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const project = async (n: string, assigneeId: string) => {
    const { id } = await prisma.project.create({
      data: { orderNumber: `IR-${tag}-${n}`, sourceId, rowHash: 'h', profileName, profileId, clientUserId: `${n} ${tag}`, name: n, deliveredBy: 'x', teamId: team, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() },
      select: { id: true },
    });
    const order = await prisma.order.create({ data: { projectId: id, orderKey: `IR-${tag}-${n}`, orderNumber: `IR-${tag}-${n}`, kamStatus: 'WIP', assigneeId }, select: { id: true } });
    await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
    return id;
  };
  mine = await project('mine', rakib.id);
  theirs = await project('theirs', sumi.id);
  old = await project('old', rakib.id);
  for (const [p, st] of [[mine, 'OPEN'], [mine, 'OPEN'], [old, 'WIP'], [mine, 'RESOLVED'], [theirs, 'OPEN']] as const) await raise(p, st);
});

afterAll(async () => {
  const projects = { in: [mine, theirs, old] };
  const userIds = { in: [rakib, sumi, lead, other, lina, mina, admin].map((u) => u.id) };
  await prisma.project.updateMany({ where: { id: projects }, data: { currentOrderId: null } });
  await prisma.issueEntry.deleteMany({ where: { projectId: projects } });
  await prisma.notification.deleteMany({ where: { recipientId: userIds } });
  await prisma.order.deleteMany({ where: { projectId: projects } });
  await prisma.project.deleteMany({ where: { id: projects } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: userIds } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userIds } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('issue reminder', () => {
  const run = (at = new Date()) => runIssueReminder(at, { userIds: [rakib, sumi, lead, other, lina, mina, admin].map((u) => u.id) });
  const rows = (u: U) => prisma.notification.findMany({ where: { recipientId: u.id, type: 'ISSUES_OPEN' }, orderBy: { id: 'asc' }, select: { payload: true, readAt: true } });

  it('runs at 10, 14 and 18 in Dhaka', () => {
    const job = getJobs().find((j) => j.name === 'issueReminder');
    expect(job).toMatchObject({ cron: '0 10,14,18 * * *' });
    expect(job?.tz ?? 'Asia/Dhaka').toBe('Asia/Dhaka');
  });

  it('says it in one line', () => {
    expect(reminderText(20, 10)).toBe("20 issues are open and 10 in WIP. Don't forget to close them.");
    expect(reminderText(1, 0)).toBe("1 issue is open. Don't forget to close it.");
    expect(reminderText(0, 2)).toBe("2 issues are in WIP. Don't forget to close them.");
  });

  it('tells a member their own, the Leader the team, and nobody else', async () => {
    expect(await run()).toEqual({ sent: 3 });
    expect((await rows(rakib))[0].payload).toMatchObject({ open: 2, wip: 1 });
    expect((await rows(sumi))[0].payload).toMatchObject({ open: 1, wip: 0 });
    expect((await rows(lead))[0].payload).toMatchObject({ open: 3, wip: 1 });
    for (const u of [other, lina, mina, admin]) expect(await rows(u)).toEqual([]);
  });

  it('a repeated run tells nobody twice; 4 hours later only the new one is unread, and not once all are resolved', async () => {
    expect(await run()).toEqual({ sent: 0 });
    await prisma.issueEntry.updateMany({ where: { projectId: theirs }, data: { status: 'RESOLVED' } });
    expect(await run(new Date(Date.now() + 4 * 3_600_000))).toEqual({ sent: 2 });
    expect((await rows(rakib)).map((r) => r.readAt === null)).toEqual([false, true]);
    expect(await rows(sumi)).toHaveLength(1);
  });
});
