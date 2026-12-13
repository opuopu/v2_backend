import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/client';
import { carryOverAssignees, type CarryOverCounts } from '../../scripts/carry-over-assignees';
import { createTestPrisma } from '../helpers/db';

// T-293 / ADR 0060 §6.4, Q4: one project assignee becomes the current order's assignee; several become helpers;
// none, nothing. Deletes nothing, safe to run again, dry run writes nothing, a person out of the team is skipped.
// Every run is scoped to this file's projects so the shared database is never touched.

const prisma = createTestPrisma() as unknown as PrismaClient;
const tag = randomUUID().slice(0, 8);
const now = new Date(Date.UTC(2299, 0, 1, 0, 0, 0, Math.floor(Math.random() * 1000)));
type U = { id: string };
const users: Record<string, U> = {};
const units: string[] = [];
let sourceId = '';
const P: Record<'none' | 'one' | 'three' | 'gone', { project: string; order: string }> = {} as never;
const DEADLINE = new Date('2026-12-20T12:00:00.000Z');

const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `CO-${tag}-${name}`, fullName: `${name} ${tag}`, email: `co-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

const scope = () => Object.values(P).map((x) => x.project);
const run = (dryRun = false) => carryOverAssignees(prisma, { dryRun, projectIds: scope(), now });
const assigneeRows = () => prisma.projectAssignee.count({ where: { projectId: { in: scope() } } });
const orderOf = (k: keyof typeof P) => prisma.order.findUniqueOrThrow({ where: { id: P[k].order } });
const helpersOf = async (k: keyof typeof P) => (await prisma.projectHelper.findMany({ where: { projectId: P[k].project }, select: { userId: true } })).map((h) => h.userId).sort();

beforeAll(async () => {
  for (const n of ['Lead', 'Rafi', 'Tania', 'Sami', 'Joy', 'Gone', 'Admin']) users[n] = await mk(n);
  const ops = (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id
    ?? (await prisma.orgUnit.create({ data: { name: `OPS ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } }).then((u) => (units.push(u.id), u.id)));
  const line = (await prisma.orgUnit.create({ data: { name: `CO line ${tag}`, type: 'SERVICE_LINE', parentId: ops }, select: { id: true } })).id;
  const team = (await prisma.orgUnit.create({ data: { name: `CO team ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  const other = (await prisma.orgUnit.create({ data: { name: `CO other ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(line, team, other);
  await prisma.membership.createMany({
    data: [
      { userId: users.Lead.id, unitId: team, position: 'HEAD' },
      { userId: users.Rafi.id, unitId: team },
      { userId: users.Tania.id, unitId: team },
      { userId: users.Sami.id, unitId: team },
      { userId: users.Joy.id, unitId: team },
      { userId: users.Gone.id, unitId: other },
    ],
  });
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `co ${tag}`, createdById: users.Admin.id },
      select: { id: true },
    })
  ).id;
  for (const k of ['none', 'one', 'three', 'gone'] as const) {
    const project = (
      await prisma.project.create({
        data: { orderNumber: `CO-${tag}-${k}`, sourceId, rowHash: 'h', profileName: `co_${tag}`, clientUserId: `CO ${tag} ${k}`, name: `CO ${tag} ${k}`, deliveredBy: 'x', teamId: team, serviceLineId: line, status: 'WIP', lastSyncedAt: new Date() },
        select: { id: true },
      })
    ).id;
    const order = (await prisma.order.create({ data: { projectId: project, orderKey: `CO-${tag}-${k}`, orderNumber: `CO-${tag}-${k}`, kamStatus: 'WIP', deadlineAt: DEADLINE }, select: { id: true } })).id;
    await prisma.project.update({ where: { id: project }, data: { currentOrderId: order } });
    P[k] = { project, order };
  }
  const by = users.Lead.id;
  await prisma.projectAssignee.createMany({
    data: [
      { projectId: P.one.project, userId: users.Rafi.id, assignedById: by },
      { projectId: P.three.project, userId: users.Tania.id, assignedById: by },
      { projectId: P.three.project, userId: users.Sami.id, assignedById: by },
      { projectId: P.three.project, userId: users.Joy.id, assignedById: by },
      { projectId: P.gone.project, userId: users.Gone.id, assignedById: by },
    ],
  });
});

afterAll(async () => {
  const ids = scope();
  await prisma.auditLog.deleteMany({ where: { entity: 'PROJECT_HELPER', entityId: 'carry-over', createdAt: now } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectAssignee.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  const userIds = Object.values(users).map((u) => u.id);
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

const expected: Partial<CarryOverCounts> = { projects: 4, withNone: 1, withOne: 2, withSeveral: 1, skipped: 1, failed: 0 };

describe('T-293 · carry-over of project assignees', () => {
  it('the dry run reports the counts and writes nothing', async () => {
    const { counts, skipped, wouldSeeFewer } = await run(true);
    expect(counts).toMatchObject({ ...expected, orderAssigneesSet: 1, helpersAdded: 3 });
    expect(skipped).toEqual([expect.objectContaining({ projectId: P.gone.project, userId: users.Gone.id, reason: 'NOT_IN_TEAM' })]);
    expect(wouldSeeFewer.map((w) => w.userId)).toEqual([users.Gone.id]);
    expect((await orderOf('one')).assigneeId).toBeNull();
    expect(await helpersOf('three')).toEqual([]);
    expect(await prisma.auditLog.count({ where: { entity: 'PROJECT_HELPER', entityId: 'carry-over', createdAt: now } })).toBe(0);
    expect(await assigneeRows()).toBe(5);
  });

  it('one assignee gets the current order; three become helpers; none and the out-of-team person are left', async () => {
    const { counts } = await run();
    expect(counts).toMatchObject({ ...expected, orderAssigneesSet: 1, helpersAdded: 3, orderAlreadyAssigned: 0, helpersAlready: 0 });
    const one = await orderOf('one');
    expect(one.assigneeId).toBe(users.Rafi.id);
    expect(one.assignedAt?.toISOString()).toBe(now.toISOString());
    expect(one.internalDeadlineAt?.toISOString()).toBe(new Date(DEADLINE.getTime() - 86_400_000).toISOString());
    expect(await helpersOf('three')).toEqual([users.Tania.id, users.Sami.id, users.Joy.id].sort());
    expect((await orderOf('three')).assigneeId).toBeNull();
    expect((await orderOf('none')).assigneeId).toBeNull();
    expect((await orderOf('gone')).assigneeId).toBeNull();
    expect(await helpersOf('gone')).toEqual([]);
    // Deletes nothing and writes no thread line.
    expect(await assigneeRows()).toBe(5);
    expect(await prisma.workEvent.count({ where: { projectId: { in: scope() } } })).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'PROJECT_HELPER', entityId: 'carry-over', createdAt: now } });
    expect(audit.meta).toMatchObject({ script: 'scripts/carry-over-assignees.ts', orderAssigneesSet: 1, helpersAdded: 3 });
  });

  it('a second run changes nothing', async () => {
    const { counts } = await run();
    expect(counts).toMatchObject({ ...expected, orderAssigneesSet: 0, helpersAdded: 0, orderAlreadyAssigned: 1, helpersAlready: 3 });
    expect((await orderOf('one')).assignedAt?.toISOString()).toBe(now.toISOString());
    expect(await helpersOf('three')).toHaveLength(3);
    expect(await assigneeRows()).toBe(5);
  });

  it('an order a Lead already gave to someone else is left and the person reported', async () => {
    await prisma.order.update({ where: { id: P.one.order }, data: { assigneeId: users.Tania.id } });
    const { counts, skipped } = await run(true);
    expect(counts.orderAssigneesSet).toBe(0);
    expect(skipped).toEqual(expect.arrayContaining([expect.objectContaining({ userId: users.Rafi.id, reason: 'ORDER_HAS_OTHER_ASSIGNEE' })]));
    expect((await orderOf('one')).assigneeId).toBe(users.Tania.id);
  });
});
