import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0077: a member removed from a team leaves their open orders of that team unassigned for the Lead.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { prisma } from '../../src/lib/prisma';
import { onMemberRemoved } from '../../src/modules/Membership/membership.hooks';

const tag = randomUUID().slice(0, 8);
let userId = '';
let teamId = '';
let otherTeam = '';
let projectId = '';
let sourceId = '';
const units: string[] = [];

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `MR-${tag}`, fullName: 'Removed', email: `mr-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  const dept = found?.id ?? (await prisma.orgUnit.create({ data: { name: `MR dept ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  if (!found) units.push(dept);
  teamId = (await prisma.orgUnit.create({ data: { name: `MR team ${tag}`, type: 'TEAM', parentId: dept }, select: { id: true } })).id;
  otherTeam = (await prisma.orgUnit.create({ data: { name: `MR other ${tag}`, type: 'TEAM', parentId: dept }, select: { id: true } })).id;
  units.push(teamId, otherTeam);
  sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mr ${tag}`, createdById: userId }, select: { id: true } })).id;
  projectId = (await prisma.project.create({ data: { orderNumber: `MR-${tag}`, sourceId, rowHash: 'h', profileName: 'p', clientUserId: `MR ${tag}`, name: `MR ${tag}`, deliveredBy: 'x', teamId, status: 'WIP', lastSyncedAt: new Date() }, select: { id: true } })).id;
  const at = new Date();
  await prisma.order.createMany({
    data: [
      { projectId, orderKey: `MR-${tag}-open`, orderNumber: `MR-${tag}-open`, kamStatus: 'WIP', deliveredByTeamId: teamId, assigneeId: userId, assignedAt: at, opsStage: 'IN_PROGRESS' },
      { projectId, orderKey: `MR-${tag}-done`, orderNumber: `MR-${tag}-done`, kamStatus: 'DELIVERED', deliveredByTeamId: teamId, assigneeId: userId, assignedAt: at, opsStage: 'DELIVERED' },
      { projectId, orderKey: `MR-${tag}-other`, orderNumber: `MR-${tag}-other`, kamStatus: 'WIP', deliveredByTeamId: otherTeam, assigneeId: userId, assignedAt: at, opsStage: 'TODO' },
    ],
  });
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { actorId: userId } });
  if (projectId) await prisma.order.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('removing a member (ADR 0077)', () => {
  it('unassigns their open orders of that team only; a delivered order and another team keep the assignee', async () => {
    await prisma.$transaction((tx) => onMemberRemoved(tx, { userId, unitId: teamId, actorId: userId }));
    const rows = await prisma.order.findMany({ where: { projectId }, select: { orderKey: true, assigneeId: true } });
    const by = Object.fromEntries(rows.map((r) => [r.orderKey.split('-').at(-1), r.assigneeId]));
    expect(by).toEqual({ open: null, done: userId, other: userId });
  });
});
