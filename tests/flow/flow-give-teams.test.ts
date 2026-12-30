import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// 2026-12-30 Give to teams: the order of teamIds picks the main team, so changing an existing main team needs
// confirmMainChange (409 without it). The first team of an order that has none needs no confirm. Removing an extra team
// drops its members and unassigns their orders; adding it back brings only its Leader.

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
  prisma.user.create({ data: { employeeId: `GT-${tag}-${name}`, fullName: `${name} ${tag}`, email: `gt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let admin: U, mgr: U, mgr2: U, leadA: U, memA: U, leadB: U, memB: U, leadC: U, salesLead: U;
let teamA = '', teamB = '', teamC = '', line = '';
let shared = '', sharedOrder = '', profileId = '', sourceId = '';
const units: string[] = [];
const nameOf = (t: string) => `${t} ${tag}`;
const NAME_A = nameOf('Code Crafters');
const NAME_B = nameOf('Team Astra');
const NAME_C = nameOf('Team Nova');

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

const setTeams = (who: U, body: Record<string, unknown>) => request(app).post(`/api/v1/flow/orders/${sharedOrder}/team`).set(auth(who.id)).send(body);
const open = (who: U, id: string) => request(app).get(`/api/v1/work/projects/${id}`).set(auth(who.id));
const extras = async (id: string) => (await prisma.projectExtraTeam.findMany({ where: { projectId: id }, orderBy: { createdAt: 'asc' }, select: { teamId: true } })).map((r) => r.teamId);

beforeAll(async () => {
  [mgr, mgr2, leadA, memA, leadB, memB, leadC, salesLead] = await Promise.all(['Opu', 'Fahim', 'Rakib', 'Sumi', 'Nadia', 'Imran', 'Lina', 'Mina'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const ops = await dept('OPERATION');
  line = await unit(`GT web ${tag}`, 'SERVICE_LINE', ops);
  const line2 = await unit(`GT game ${tag}`, 'SERVICE_LINE', ops);
  teamA = await unit(NAME_A, 'TEAM', line);
  teamB = await unit(NAME_B, 'TEAM', line);
  teamC = await unit(NAME_C, 'TEAM', line);
  await unit(nameOf('Team Orbit'), 'TEAM', line2);
  const sales = await unit(`GT sales ${tag}`, 'TEAM', await unit(`GT sales line ${tag}`, 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: mgr.id, unitId: line, position: 'HEAD' },
      { userId: mgr2.id, unitId: line2, position: 'HEAD' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: memA.id, unitId: teamA },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: memB.id, unitId: teamB },
      { userId: leadC.id, unitId: teamC, position: 'HEAD' },
      { userId: salesLead.id, unitId: sales, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `gt_${tag}`, salesTeamId: sales }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `gt ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const project = async (n: string) => {
    const { id } = await prisma.project.create({
      data: { orderNumber: `GT-${tag}-${n}`, projectKey: `gt${tag}-${n}|gt_${tag}`, sourceId, rowHash: 'h', profileName: `gt_${tag}`, profileId, clientUserId: `GT${tag}-${n}`, name: `${n} ${tag}`, deliveredBy: NAME_A, teamId: teamA, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-12-01'), lastSyncedAt: new Date() },
      select: { id: true },
    });
    const order = await prisma.order.create({ data: { projectId: id, orderKey: `GT-${tag}-${n}`, orderNumber: `GT-${tag}-${n}`, kamStatus: 'WIP', deliveredByTeamId: teamA, assigneeId: memA.id }, select: { id: true } });
    await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
    await prisma.workItem.create({ data: { projectId: id, kind: 'CLIENT_MESSAGE', status: 'NEW', fromSide: 'SALES', body: `Client note ${n}`, createdById: salesLead.id } });
    return { id, order: order.id };
  };
  ({ id: shared, order: sharedOrder } = await project('shared'));
});

afterAll(async () => {
  const userIds = [admin, mgr, mgr2, leadA, memA, leadB, memB, leadC, salesLead].map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `GT${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: userIds } }, { projectId: { in: ids } }] } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ids, ...orderIds] } }, { actorId: { in: userIds } }] } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});


const orderOf = (id: string) => prisma.order.findUniqueOrThrow({ where: { id }, select: { projectId: true, assigneeId: true } });

describe('Give to teams: the main team', () => {
  it('refuses a main team change without the confirm, also in the older { teamId } body; nothing changes', async () => {
    const a = await setTeams(mgr, { teamIds: [teamB] });
    expect(a.status).toBe(409);
    expect(a.body.message).toBe('Confirm the main team change');
    expect((await setTeams(mgr, { teamId: teamB })).status).toBe(409);
    expect((await setTeams(mgr, { teamIds: [teamB, teamA], confirmMainChange: false })).status).toBe(409);
    expect(await orderOf(sharedOrder)).toEqual({ projectId: shared, assigneeId: memA.id });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: shared }, select: { teamId: true } })).teamId).toBe(teamA);
  });

  it('keeping the main team and adding an extra one needs no confirm', async () => {
    expect((await setTeams(mgr, { teamIds: [teamA, teamB] })).status).toBe(200);
    expect(await extras(shared)).toEqual([teamB]);
  });

  it('removing an extra team drops its members and unassigns their orders; messages stay', async () => {
    expect((await request(app).post(`/api/v1/work/projects/${shared}/helpers`).set(auth(leadB.id)).send({ userId: memB.id })).status).toBe(201);
    const second = await prisma.order.create({ data: { projectId: shared, orderKey: `GT-${tag}-second`, orderNumber: `GT-${tag}-second`, kamStatus: 'WIP', deliveredByTeamId: teamA, assigneeId: memB.id }, select: { id: true } });
    expect((await open(memB, shared)).status).toBe(200);
    const items = await prisma.workItem.count({ where: { projectId: shared } });
    expect((await setTeams(mgr, { teamIds: [teamA] })).status).toBe(200);
    expect(await extras(shared)).toEqual([]);
    expect((await orderOf(second.id)).assigneeId).toBeNull();
    expect((await orderOf(sharedOrder)).assigneeId).toBe(memA.id);
    expect((await open(memB, shared)).status).toBe(404);
    expect((await open(leadB, shared)).status).toBe(404);
    expect(await prisma.workItem.count({ where: { projectId: shared } })).toBe(items);
  });

  it('adding the team back brings only its Leader', async () => {
    expect((await setTeams(mgr, { teamIds: [teamA, teamB] })).status).toBe(200);
    expect((await open(leadB, shared)).status).toBe(200);
    expect((await open(memB, shared)).status).toBe(404);
    expect(await prisma.projectHelper.count({ where: { projectId: shared, userId: memB.id } })).toBe(0);
  });

  it('with the confirm the order moves to the new main team and its assignee is cleared', async () => {
    const res = await setTeams(mgr, { teamIds: [teamC], confirmMainChange: true });
    expect(res.status).toBe(200);
    expect(res.body.data.team).toEqual({ id: teamC, name: NAME_C });
    const o = await orderOf(sharedOrder);
    expect(o.assigneeId).toBeNull();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: o.projectId }, select: { teamId: true } })).teamId).toBe(teamC);
  });

  it('the first team of an order that has none needs no confirm', async () => {
    const { id } = await prisma.project.create({
      data: { orderNumber: `GT-${tag}-none`, projectKey: `gt${tag}-none|gt_${tag}`, sourceId, rowHash: 'h', profileName: `gt_${tag}`, profileId, clientUserId: `GT${tag}-none`, name: `none ${tag}`, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-12-01'), lastSyncedAt: new Date() },
      select: { id: true },
    });
    const order = await prisma.order.create({ data: { projectId: id, orderKey: `GT-${tag}-none`, orderNumber: `GT-${tag}-none`, kamStatus: 'WIP' }, select: { id: true } });
    await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
    const res = await request(app).post(`/api/v1/flow/orders/${order.id}/team`).set(auth(admin.id)).send({ teamIds: [teamA], expectNoTeam: true });
    expect(res.status).toBe(200);
    expect(res.body.data.team).toEqual({ id: teamA, name: NAME_A });
  });
});
