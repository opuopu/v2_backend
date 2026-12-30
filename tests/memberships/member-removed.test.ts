import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0077: a member removed from a team leaves their open orders of that team unassigned for the Lead.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ disconnect: async () => undefined }));

import { prisma } from '../../src/lib/prisma';
import { getOrgTree } from '../../src/authz/orgTree';
import type { Actor } from '../../src/authz/types';
import { onMemberRemoved } from '../../src/modules/Membership/membership.hooks';
import { blockUser, deleteUser } from '../../src/modules/User/user.service';

const tag = randomUUID().slice(0, 8);
let userId = '';
let adminId = '';
const people: string[] = [];
let teamId = '';
let otherTeam = '';
let projectId = '';
let sourceId = '';
const units: string[] = [];

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `MR-${tag}`, fullName: 'Removed', email: `mr-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  adminId = (await prisma.user.create({ data: { employeeId: `MR-${tag}-admin`, fullName: 'Admin', email: `mr-${tag}-admin@example.test`, accountStatus: 'ACTIVE', systemRole: 'SUPER_ADMIN' }, select: { id: true } })).id;
  people.push(userId, adminId);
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
      { projectId, orderKey: `MR-${tag}-project`, orderNumber: `MR-${tag}-project`, kamStatus: 'WIP', deliveredByTeamId: null, assigneeId: userId, assignedAt: at, opsStage: 'QC' },
    ],
  });
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: people } }, { entityId: { in: people } }] } });
  if (projectId) await prisma.order.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: people } } });
  await prisma.$disconnect();
});

describe('removing a member (ADR 0077)', () => {
  it('unassigns their open orders of that team only (Delivered By or, when empty, the project team); a delivered order and another team keep the assignee', async () => {
    await prisma.$transaction((tx) => onMemberRemoved(tx, { userId, unitId: teamId, actorId: userId }));
    const rows = await prisma.order.findMany({ where: { projectId }, select: { orderKey: true, assigneeId: true } });
    const by = Object.fromEntries(rows.map((r) => [r.orderKey.split('-').at(-1), r.assigneeId]));
    expect(by).toEqual({ open: null, done: userId, other: userId, project: null });
  });
});

describe('blocking or deleting a member (ADR 0077)', () => {
  const person = async (name: string) => {
    const id = (await prisma.user.create({ data: { employeeId: `MR-${tag}-${name}`, fullName: name, email: `mr-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
    people.push(id);
    await prisma.membership.create({ data: { userId: id, unitId: teamId } });
    const at = new Date();
    await prisma.order.createMany({
      data: (['IN_PROGRESS', 'DELIVERED'] as const).map((opsStage) => ({ projectId, orderKey: `MR-${tag}-${name}-${opsStage}`, orderNumber: `MR-${tag}-${name}-${opsStage}`, kamStatus: 'WIP', deliveredByTeamId: otherTeam, assigneeId: id, assignedAt: at, opsStage })),
    });
    return id;
  };
  const stagesOf = async (id: string) => (await prisma.order.findMany({ where: { projectId, assigneeId: id }, select: { opsStage: true } })).map((o) => o.opsStage);
  const admin = (): Actor => ({ id: adminId, systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deleted: false, memberships: [], toolPermissions: [], isComplaintManager: false });

  afterAll(async () => {
    await prisma.membership.deleteMany({ where: { userId: { in: people } } });
  });

  it('a blocked person keeps only their delivered orders', async () => {
    const id = await person('blocked');
    await blockUser(admin(), await getOrgTree(), id);
    expect(await stagesOf(id)).toEqual(['DELIVERED']);
  });

  it('a deleted person keeps only their delivered orders', async () => {
    const id = await person('deleted');
    await deleteUser(admin(), await getOrgTree(), id);
    expect(await stagesOf(id)).toEqual(['DELIVERED']);
  });
});
