import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The Team and Member filters of the Orders page: each role filters only inside its own teams, a team or person outside
// them is refused (403), a team matches the order's team or an extra team of its project (ADR 0142), and the tab counts
// follow the filter. Real database; assertions look only at this file's rows (the search text is this run's tag).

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
  prisma.user.create({ data: { employeeId: `OF-${tag}-${name}`, fullName: `${name} ${tag}`, email: `of-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let admin: U, viewer: U, mgrA: U, leadA: U, memA: U, memA2: U, memC: U, memB: U, sLead: U, sMem: U;
const units: string[] = [];
const projects: Record<string, string> = {};
let tA = '', tA2 = '', tB = '';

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
const project = async (name: string, teamId: string, assigneeId: string) => {
  const id = (
    await prisma.project.create({
      data: { orderNumber: `OF-${tag}-${name}`, rowHash: 'h', profileName: `of_none_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`, teamId, status: 'WIP', lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: { projectId: id, orderKey: `OF-${tag}-${name}`, orderNumber: `OF-${tag}-${name}`, kamStatus: 'WIP', deliveredByTeamId: teamId, assigneeId, opsStage: 'IN_PROGRESS', deadlineAt: new Date(Date.now() + 5 * 86_400_000) },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
};

type Tabs = Record<'open' | 'overdue' | 'soon' | 'issues' | 'delivered' | 'all', number>;
const get = (who: U, query: Record<string, string>) => request(app).get('/api/v1/flow/orders').query({ q: tag, tab: 'all', ...query }).set(auth(who.id));
const list = async (who: U, query: Record<string, string> = {}) => {
  const res = await get(who, query);
  expect(res.status).toBe(200);
  const body = res.body as { data: { projectId: string }[]; meta: { tabs: Tabs } };
  return { names: body.data.map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId)).sort(), tabs: body.meta.tabs };
};
const refused = async (who: U, query: Record<string, string>) => {
  const res = await get(who, query);
  expect(res.status).toBe(403);
  return res.body.message as string;
};
type Choices = { teams: { id: string; name: string }[]; members: { id: string; name: string; teamIds: string[] }[] };
const choices = async (who: U): Promise<Choices> => {
  const res = await request(app).get('/api/v1/flow/order-filters').set(auth(who.id));
  expect(res.status).toBe(200);
  return res.body.data as Choices;
};
const ours = (c: Choices) => ({ teams: c.teams.map((t) => t.id).filter((id) => units.includes(id)).sort(), members: c.members.filter((m) => m.name.endsWith(tag)).map((m) => m.id).sort() });

beforeAll(async () => {
  [admin, viewer, mgrA, leadA, memA, memA2, memC, memB, sLead, sMem] = await Promise.all([
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }), mk('MgrA'), mk('LeadA'), mk('MemA'), mk('MemATwo'), mk('MemC'), mk('MemB'), mk('SLead'), mk('SMem'),
  ]);
  const ops = await dept('OPERATION');
  const lineA = await unit('Filter line A', 'SERVICE_LINE', ops);
  const lineB = await unit('Filter line B', 'SERVICE_LINE', ops);
  tA = await unit('Filter team A', 'TEAM', lineA);
  tA2 = await unit('Filter team A2', 'TEAM', lineA);
  tB = await unit('Filter team B', 'TEAM', lineB);
  const sTeam = await unit('Filter sales team', 'TEAM', await unit('Filter sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: mgrA.id, unitId: lineA, position: 'HEAD' },
      { userId: leadA.id, unitId: tA, position: 'HEAD' },
      { userId: memA.id, unitId: tA },
      { userId: memA2.id, unitId: tA },
      { userId: memC.id, unitId: tA2 },
      { userId: memB.id, unitId: tB },
      { userId: sLead.id, unitId: sTeam, position: 'HEAD' },
      { userId: sMem.id, unitId: sTeam },
    ],
  });
  invalidateOrgTree();
  await project('a1', tA, memA.id);
  await project('a2', tA, memA2.id);
  await project('a3', tA2, memC.id);
  await project('b1', tB, memB.id);
  // ADR 0142: team B's thread with team A as an extra team.
  await project('shared', tB, memB.id);
  await prisma.projectExtraTeam.create({ data: { projectId: projects.shared, teamId: tA } });
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.projectExtraTeam.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Orders page Team and Member filters', () => {
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/flow/order-filters')).status).toBe(401);
  });

  it('Super Admin and Viewer filter by any Operation team and person; a team matches its extra-team threads', async () => {
    expect((await list(admin, { teamId: tA })).names).toEqual(['a1', 'a2', 'shared']);
    expect((await list(admin, { assigneeId: memA.id })).names).toEqual(['a1']);
    expect((await list(admin, { teamId: tA, assigneeId: memB.id })).names).toEqual(['shared']);
    expect((await list(viewer, { teamId: tB })).names).toEqual(['b1', 'shared']);
    expect(ours(await choices(admin))).toEqual({ teams: [tA, tA2, tB].sort(), members: [leadA, memA, memA2, memC, memB].map((u) => u.id).sort() });
    expect(ours(await choices(viewer)).teams).toEqual([tA, tA2, tB].sort());
  });

  it('the tab counts follow the filter', async () => {
    const r = await list(mgrA, { teamId: tA2 });
    expect(r.names).toEqual(['a3']);
    expect(r.tabs.all).toBe(1);
    expect(r.tabs.open).toBe(1);
  });

  it('an Operations Manager filters only inside the teams of their own service line', async () => {
    expect(ours(await choices(mgrA))).toEqual({ teams: [tA, tA2].sort(), members: [leadA, memA, memA2, memC].map((u) => u.id).sort() });
    expect((await list(mgrA, { teamId: tA })).names).toEqual(['a1', 'a2', 'shared']);
    expect((await list(mgrA, { assigneeId: memC.id })).names).toEqual(['a3']);
    expect(await refused(mgrA, { teamId: tB })).toBe('You can filter only by your own teams.');
    expect(await refused(mgrA, { assigneeId: memB.id })).toBe('You can filter only by people of your own teams.');
  });

  it('a Team Leader filters only by their own team and its people', async () => {
    expect(ours(await choices(leadA))).toEqual({ teams: [tA], members: [leadA, memA, memA2].map((u) => u.id).sort() });
    expect((await list(leadA, { assigneeId: memA2.id })).names).toEqual(['a2']);
    expect((await list(leadA, { teamId: tA })).names).toEqual(['a1', 'a2', 'shared']);
    await refused(leadA, { teamId: tA2 });
    await refused(leadA, { teamId: tB });
    await refused(leadA, { assigneeId: memC.id });
    await refused(leadA, { assigneeId: memB.id });
  });

  it('an Operation member, Sales Leader and Sales member get no filter', async () => {
    for (const who of [memA, sLead, sMem]) {
      expect(await choices(who)).toEqual({ teams: [], members: [] });
      await refused(who, { teamId: tA });
    }
    await refused(memA, { assigneeId: memA2.id });
    await refused(sMem, { assigneeId: memA.id });
    // A person filtering by themselves is not widened to anything new.
    expect((await list(memA, { assigneeId: memA.id })).names).toEqual(['a1']);
  });
});
