import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up: Assign/Reassign and Helpers list the members of every project team, grouped (main first). Super
// Admin sees every team, an Operation Manager the teams under their own line, a Team Leader (main or extra) their own
// team. A person of a project team the caller may not use is refused with 403; anyone outside the project's teams 422.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', async (real) => ({ ...(await real<object>()), queueFanout: async () => undefined }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `MTA-${tag}-${name}`, fullName: `${name} ${tag}`, email: `mta-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let admin: U, mgr: U, mgr2: U, leadA: U, memA: U, leadB: U, memB: U, leadD: U, memD: U, leadC: U, outsider: U;
let teamA = '', teamB = '', teamC = '', teamD = '';
let projectId = '', orderId = '', profileId = '', sourceId = '';
const units: string[] = [];
const NAME_A = `Team Astra ${tag}`;
const NAME_B = `Tech Squad Solutions ${tag}`;
const NAME_D = `Team Orbit ${tag}`;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

type Group = { teamId: string; heading: string; main: boolean; members: { id: string; self: boolean; line: string }[] };
const assignList = (who: U) => request(app).get(`/api/v1/work/orders/${orderId}/assign-list`).set(auth(who.id));
const assign = (who: U, assigneeId: string) => request(app).post(`/api/v1/work/orders/${orderId}/assign`).set(auth(who.id)).send({ assigneeId });
const helpers = (who: U) => request(app).get(`/api/v1/work/projects/${projectId}/helpers`).set(auth(who.id));
const addHelper = (who: U, userId: string) => request(app).post(`/api/v1/work/projects/${projectId}/helpers`).set(auth(who.id)).send({ userId });
const removeHelper = (who: U, userId: string) => request(app).delete(`/api/v1/work/projects/${projectId}/helpers/${userId}`).set(auth(who.id));
const teamsOf = (groups: Group[]) => groups.map((g) => g.teamId);

beforeAll(async () => {
  [mgr, mgr2, leadA, memA, leadB, memB, leadD, memD, leadC, outsider] = await Promise.all(['Opu', 'Fahim', 'Rakib', 'Sumi', 'Nadia', 'Imran', 'Tania', 'Jamil', 'Lina', 'Karim'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const ops = await dept('OPERATION');
  const line = await unit(`MTA web ${tag}`, 'SERVICE_LINE', ops);
  const line2 = await unit(`MTA game ${tag}`, 'SERVICE_LINE', ops);
  teamA = await unit(NAME_A, 'TEAM', line);
  teamB = await unit(NAME_B, 'TEAM', line);
  teamC = await unit(`Team Nova ${tag}`, 'TEAM', line);
  teamD = await unit(NAME_D, 'TEAM', line2);
  const sales = await unit(`MTA sales ${tag}`, 'TEAM', await unit(`MTA sales line ${tag}`, 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: mgr.id, unitId: line, position: 'HEAD' },
      { userId: mgr2.id, unitId: line2, position: 'HEAD' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: memA.id, unitId: teamA },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: memB.id, unitId: teamB },
      { userId: leadD.id, unitId: teamD, position: 'HEAD' },
      { userId: memD.id, unitId: teamD },
      { userId: leadC.id, unitId: teamC, position: 'HEAD' },
      { userId: outsider.id, unitId: sales },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `mta_${tag}`, salesTeamId: sales }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mta ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  projectId = (
    await prisma.project.create({
      data: { orderNumber: `MTA-${tag}`, projectKey: `mta${tag}|mta_${tag}`, sourceId, rowHash: 'h', profileName: `mta_${tag}`, profileId, clientUserId: `MTA${tag}`, name: `Landing page ${tag}`, deliveredBy: NAME_A, teamId: teamA, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-12-01'), lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
  orderId = (await prisma.order.create({ data: { projectId, orderKey: `MTA-${tag}`, orderNumber: `MTA-${tag}`, kamStatus: 'WIP', deliveredByTeamId: teamA, deadlineAt: new Date(Date.now() + 5 * 86_400_000) }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: projectId }, data: { currentOrderId: orderId } });
  await prisma.projectExtraTeam.create({ data: { projectId, teamId: teamB, createdAt: new Date(Date.now() - 2000) } });
  await prisma.projectExtraTeam.create({ data: { projectId, teamId: teamD, createdAt: new Date(Date.now() - 1000) } });
});

afterAll(async () => {
  const userIds = [admin, mgr, mgr2, leadA, memA, leadB, memB, leadD, memD, leadC, outsider].map((u) => u.id);
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: userIds } }, { projectId }] } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [projectId, orderId] } }, { actorId: { in: userIds } }] } });
  await prisma.ticket.deleteMany({ where: { orderId } });
  await prisma.workItem.deleteMany({ where: { projectId } });
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.projectHelper.deleteMany({ where: { projectId } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId } });
  await prisma.project.updateMany({ where: { id: projectId }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Assign / Reassign list across project teams', () => {
  it('Super Admin sees every project team, grouped, main first', async () => {
    const res = await assignList(admin);
    expect(res.status).toBe(200);
    const groups = res.body.data.groups as Group[];
    expect(teamsOf(groups)).toEqual([teamA, teamB, teamD]);
    expect(groups.map((g) => g.heading)).toEqual([`${NAME_A} (main)`, NAME_B, NAME_D]);
    expect(groups[0].main).toBe(true);
    expect(groups[1].members.map((m) => m.id)).toEqual(expect.arrayContaining([leadB.id, memB.id]));
    expect(groups[2].members.find((m) => m.id === memD.id)?.line).toBe(`Jamil ${tag} · 0 active orders`);
    expect(res.body.data.self).toBeNull();
    expect((res.body.data.members as { id: string }[]).map((m) => m.id)).toEqual(expect.arrayContaining([memA.id, memB.id, memD.id]));
  });

  it('an Operation Manager sees only the teams under their line, with "Me (Manager)" on top', async () => {
    const res = await assignList(mgr);
    expect(res.status).toBe(200);
    expect(teamsOf(res.body.data.groups)).toEqual([teamA, teamB]);
    expect(res.body.data.self).toMatchObject({ id: mgr.id, name: 'Me (Manager)', self: true });
    expect(res.body.data.members[0]).toMatchObject({ id: mgr.id, self: true });
    const other = await assignList(mgr2);
    expect(other.status).toBe(200);
    expect(teamsOf(other.body.data.groups)).toEqual([teamD]);
  });

  it('a Team Leader (main or extra) sees only their own team; a team not on the project gets 403', async () => {
    expect(teamsOf((await assignList(leadA)).body.data.groups)).toEqual([teamA]);
    const b = await assignList(leadB);
    expect(b.status).toBe(200);
    expect(teamsOf(b.body.data.groups)).toEqual([teamB]);
    expect(b.body.data.groups[0]).toMatchObject({ main: false, heading: NAME_B });
    expect(b.body.data.self).toBeNull();
    expect(teamsOf((await assignList(leadD)).body.data.groups)).toEqual([teamD]);
    expect((await assignList(leadC)).status).toBe(403);
    expect((await assignList(memB)).status).toBe(403);
  });

  it('an assignee outside the caller\'s teams is refused: 403 for another project team, 422 for an outsider', async () => {
    const res = await assign(leadB, memA.id);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Pick someone from a team you lead on this project.');
    expect((await assign(mgr, memD.id)).status).toBe(403);
    expect((await assign(leadB, outsider.id)).status).toBe(422);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { assigneeId: true } })).assigneeId).toBeNull();
  });

  it('the extra Leader assigns from their own team; the order still has one assignee; Super Admin reassigns to a third team', async () => {
    expect((await assign(leadB, memB.id)).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { assigneeId: true } })).assigneeId).toBe(memB.id);
    expect((await assign(admin, memD.id)).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { assigneeId: true } })).assigneeId).toBe(memD.id);
    const audit = await prisma.auditLog.findFirst({ where: { entity: 'ORDER', entityId: orderId, action: 'REASSIGN' }, orderBy: { createdAt: 'desc' }, select: { meta: true } });
    expect(audit?.meta).toMatchObject({ teamId: teamD });
  });
});

describe('Helpers across project teams', () => {
  it('lists the same groups per role', async () => {
    expect(teamsOf((await helpers(admin)).body.data.groups)).toEqual([teamA, teamB, teamD]);
    expect(teamsOf((await helpers(mgr)).body.data.groups)).toEqual([teamA, teamB]);
    expect(teamsOf((await helpers(mgr2)).body.data.groups)).toEqual([teamD]);
    expect(teamsOf((await helpers(leadA)).body.data.groups)).toEqual([teamA]);
    const b = await helpers(leadB);
    expect(teamsOf(b.body.data.groups)).toEqual([teamB]);
    expect(b.body.data.groups[0].heading).toBe(NAME_B);
    expect((await helpers(leadC)).status).toBe(403);
  });

  it('a Leader adds only their own team\'s people; another project team 403, an outsider 422', async () => {
    expect((await addHelper(leadB, memA.id)).status).toBe(403);
    expect((await addHelper(leadB, outsider.id)).status).toBe(422);
    expect((await addHelper(leadB, memB.id)).status).toBe(201);
    expect((await addHelper(admin, memA.id)).status).toBe(201);
    // An added helper no longer shows in the pick list.
    expect((await helpers(leadB)).body.data.groups[0].members.map((m: { id: string }) => m.id)).not.toContain(memB.id);
  });

  it('a Leader of an extra team removes only their own team\'s helpers; the main Leader removes any (as today)', async () => {
    expect((await removeHelper(leadB, memA.id)).status).toBe(403);
    expect((await removeHelper(mgr2, memB.id)).status).toBe(403);
    expect((await removeHelper(leadA, memB.id)).status).toBe(200);
    expect((await removeHelper(leadA, memA.id)).status).toBe(200);
    expect(await prisma.projectHelper.count({ where: { projectId } })).toBe(0);
  });
});

describe('Active orders count on the assign list', () => {
  it('counts the same stages as the dashboard: Delivered and Done are not active', async () => {
    const countOf = async () => {
      const groups = (await assignList(admin)).body.data.groups as Group[];
      return (groups.find((g) => g.teamId === teamD)?.members.find((m) => m.id === memD.id) as { activeOrders: number } | undefined)?.activeOrders;
    };
    const before = await countOf();
    const at = new Date();
    await prisma.order.createMany({
      data: (['IN_PROGRESS', 'DELIVERED', 'DONE'] as const).map((opsStage) => ({ projectId, orderKey: `MTA-${tag}-${opsStage}`, orderNumber: `MTA-${tag}-${opsStage}`, kamStatus: 'WIP', deliveredByTeamId: teamD, assigneeId: memD.id, assignedAt: at, opsStage })),
    });
    expect(await countOf()).toBe((before ?? 0) + 1);
  });
});
