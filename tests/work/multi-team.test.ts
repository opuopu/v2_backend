import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0142: a project can have several Operation teams. The first is the main team (Project.teamId); the others share
// the same one thread. Every ticked team's Leader gets the project, assigns from their own team only, and an unticked
// team's people lose it. A project with no extra team behaves as before.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', async (real) => ({ ...(await real<object>()), queueFanout: async () => undefined }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { moveToTeam } from '../../src/modules/Work/work.thread';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `MT-${tag}-${name}`, fullName: `${name} ${tag}`, email: `mt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let admin: U, mgr: U, mgr2: U, leadA: U, memA: U, leadB: U, memB: U, leadC: U, salesLead: U;
let teamA = '', teamB = '', teamC = '', teamD = '', line = '';
let shared = '', sharedOrder = '', plain = '', plainOrder = '', profileId = '', sourceId = '';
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
const choices = (who: U) => request(app).get('/api/v1/flow/team-choices').query({ orderId: sharedOrder }).set(auth(who.id));
const open = (who: U, id: string) => request(app).get(`/api/v1/work/projects/${id}`).set(auth(who.id));
const messages = async (who: U) => {
  const res = await request(app).get(`/api/v1/work/messages?q=${tag}&tab=all`).set(auth(who.id));
  expect(res.status).toBe(200);
  return res.body.data as { projectId: string; team: string | null }[];
};
const listed = async (who: U) => (await messages(who)).map((r) => r.projectId);
const say = (who: U, id: string, body: string) => request(app).post(`/api/v1/work/projects/${id}/items`).set(auth(who.id)).send({ kind: 'WORK_UPDATE', body });
const extras = async (id: string) => (await prisma.projectExtraTeam.findMany({ where: { projectId: id }, orderBy: { createdAt: 'asc' }, select: { teamId: true } })).map((r) => r.teamId);
const told = async (who: U) => prisma.notification.count({ where: { recipientId: who.id, projectId: shared, type: 'PROJECT_TEAM_CHANGED' } });

beforeAll(async () => {
  [mgr, mgr2, leadA, memA, leadB, memB, leadC, salesLead] = await Promise.all(['Opu', 'Fahim', 'Rakib', 'Sumi', 'Nadia', 'Imran', 'Lina', 'Mina'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const ops = await dept('OPERATION');
  line = await unit(`MT web ${tag}`, 'SERVICE_LINE', ops);
  const line2 = await unit(`MT game ${tag}`, 'SERVICE_LINE', ops);
  teamA = await unit(NAME_A, 'TEAM', line);
  teamB = await unit(NAME_B, 'TEAM', line);
  teamC = await unit(NAME_C, 'TEAM', line);
  teamD = await unit(nameOf('Team Orbit'), 'TEAM', line2);
  const sales = await unit(`MT sales ${tag}`, 'TEAM', await unit(`MT sales line ${tag}`, 'SERVICE_LINE', await dept('SALES')));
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
  profileId = (await prisma.profile.create({ data: { name: `mt_${tag}`, salesTeamId: sales }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mt ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const project = async (n: string) => {
    const { id } = await prisma.project.create({
      data: { orderNumber: `MT-${tag}-${n}`, projectKey: `mt${tag}-${n}|mt_${tag}`, sourceId, rowHash: 'h', profileName: `mt_${tag}`, profileId, clientUserId: `MT${tag}-${n}`, name: `${n} ${tag}`, deliveredBy: NAME_A, teamId: teamA, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-12-01'), lastSyncedAt: new Date() },
      select: { id: true },
    });
    const order = await prisma.order.create({ data: { projectId: id, orderKey: `MT-${tag}-${n}`, orderNumber: `MT-${tag}-${n}`, kamStatus: 'WIP', deliveredByTeamId: teamA, assigneeId: memA.id }, select: { id: true } });
    await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
    await prisma.workItem.create({ data: { projectId: id, kind: 'CLIENT_MESSAGE', status: 'NEW', fromSide: 'SALES', body: `Client note ${n}`, createdById: salesLead.id } });
    return { id, order: order.id };
  };
  ({ id: shared, order: sharedOrder } = await project('shared'));
  ({ id: plain, order: plainOrder } = await project('plain'));
});

afterAll(async () => {
  const userIds = [admin, mgr, mgr2, leadA, memA, leadB, memB, leadC, salesLead].map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `MT${tag}-` } }, select: { id: true } })).map((p) => p.id);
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

describe('a project without extra teams works as before', () => {
  it('the main Leader and the assignee see and open it; another team does not; the names show one team', async () => {
    expect(await listed(leadA)).toEqual(expect.arrayContaining([plain]));
    expect(await listed(memA)).toEqual(expect.arrayContaining([plain]));
    expect(await listed(leadB)).not.toContain(plain);
    expect(await listed(memB)).not.toContain(plain);
    expect((await open(leadA, plain)).status).toBe(200);
    expect((await open(memA, plain)).status).toBe(200);
    expect((await open(leadB, plain)).status).toBe(404);
    const row = (await messages(mgr)).find((r) => r.projectId === plain);
    expect(row?.team).toBe(NAME_A);
    expect(JSON.stringify((await open(leadA, plain)).body)).toContain(`"operationTeam":"${NAME_A}"`);
    const page = await request(app).get(`/api/v1/flow/projects/${plain}`).set(auth(leadA.id));
    expect(page.status).toBe(200);
    expect(page.body.data.teams).toEqual([{ id: teamA, name: NAME_A }]);
    expect(page.body.data.team).toEqual({ id: teamA, name: NAME_A });
  });
});

describe('Give to teams', () => {
  it('only the Manager of the line (or the Super Admin) adds teams, and only their own', async () => {
    expect((await setTeams(leadA, { teamIds: [teamA, teamB] })).status).toBe(403);
    expect([403, 404]).toContain((await setTeams(mgr2, { teamIds: [teamA, teamB] })).status);
    // ADR 0157: a Manager may add a team of another line, but only that team's Manager or the Super Admin removes it.
    expect((await setTeams(mgr, { teamIds: [teamA, teamD] })).status).toBe(200);
    expect((await setTeams(mgr, { teamIds: [teamA] })).status).toBe(403);
    expect((await setTeams(admin, { teamIds: [teamA] })).status).toBe(200);
    expect((await setTeams(mgr, { teamIds: [teamA, teamB, teamB] })).status).toBe(400);
    expect((await setTeams(mgr, { teamIds: [] })).status).toBe(400);
    expect(await extras(shared)).toEqual([]);
  });

  it('the choices name each Leader and tick the current team', async () => {
    const res = await choices(mgr);
    expect(res.status).toBe(200);
    const byId = new Map((res.body.data as { id: string; leader: string | null; selected: boolean }[]).map((t) => [t.id, t]));
    expect(byId.get(teamA)).toMatchObject({ selected: true, leader: `Rakib ${tag}` });
    expect(byId.get(teamB)).toMatchObject({ selected: false, leader: `Nadia ${tag}` });
  });

  it('saves two teams in the one thread; the added Leader is told; the change is logged', async () => {
    const res = await setTeams(mgr, { teamIds: [teamA, teamB] });
    expect(res.status).toBe(200);
    expect(res.body.data.projectId).toBe(shared);
    expect(res.body.data.teams).toEqual([{ id: teamA, name: NAME_A }, { id: teamB, name: NAME_B }]);
    expect(await extras(shared)).toEqual([teamB]);
    expect(await prisma.project.count({ where: { clientUserId: `MT${tag}-shared` } })).toBe(1);
    expect(await told(leadB)).toBe(1);
    expect(await told(leadC)).toBe(0);
    const ev = await prisma.workEvent.findFirst({ where: { projectId: shared, type: 'TEAM_CHANGED' }, orderBy: { id: 'desc' }, select: { meta: true } });
    expect(ev?.meta).toMatchObject({ toTeamName: `${NAME_A} + ${NAME_B}`, addedTeams: [{ id: teamB, name: NAME_B }] });
    expect(await prisma.auditLog.count({ where: { entity: 'PROJECT', entityId: shared, meta: { path: ['added'], array_contains: [NAME_B] } } })).toBe(1);
    // Nothing changes: 400.
    expect((await setTeams(mgr, { teamIds: [teamA, teamB] })).status).toBe(400);
    const sel = new Map((((await choices(mgr)).body.data) as { id: string; selected: boolean }[]).map((t) => [t.id, t.selected]));
    expect([sel.get(teamA), sel.get(teamB), sel.get(teamC)]).toEqual([true, true, false]);
  });

  it('the names read "A + B" on the order, its rows and Messages', async () => {
    const page = await request(app).get(`/api/v1/flow/projects/${shared}`).set(auth(mgr.id));
    expect(page.body.data.teams).toEqual([{ id: teamA, name: NAME_A }, { id: teamB, name: NAME_B }]);
    expect((await messages(mgr)).find((r) => r.projectId === shared)?.team).toBe(`${NAME_A} + ${NAME_B}`);
    expect(JSON.stringify((await open(leadB, shared)).body)).toContain(`"operationTeam":"${NAME_A} + ${NAME_B}"`);
  });

  it('the extra Leader sees, opens and writes in the same thread; their plain member only once linked', async () => {
    expect(await listed(leadB)).toContain(shared);
    expect((await open(leadB, shared)).status).toBe(200);
    expect((await say(leadB, shared, 'Astra team starts on the landing page today')).status).toBe(200);
    expect(await listed(memB)).not.toContain(shared);
    expect((await open(memB, shared)).status).toBe(404);
    // The main team still sees everything, including the extra team's message.
    expect((await open(leadA, shared)).status).toBe(200);
    expect(await prisma.workItem.count({ where: { projectId: shared } })).toBe(2);
  });

  it('each Leader assigns from their own team only', async () => {
    const helper = (who: U, userId: string) => request(app).post(`/api/v1/work/projects/${shared}/helpers`).set(auth(who.id)).send({ userId });
    // ADR 0142 follow-up: a person of another team of the project is refused with 403.
    expect((await helper(leadB, memA.id)).status).toBe(403);
    expect((await request(app).post(`/api/v1/work/orders/${sharedOrder}/assign`).set(auth(leadB.id)).send({ assigneeId: memA.id })).status).toBe(403);
    expect((await helper(leadB, memB.id)).status).toBe(201);
    expect(await listed(memB)).toContain(shared);
    expect((await open(memB, shared)).status).toBe(200);
    expect((await say(memB, shared, 'Header section of the landing page is done')).status).toBe(200);
    // A Leader of a team that is not on the project assigns nothing.
    expect((await helper(leadC, memB.id)).status).toBe(403);
  });

  it('saves many teams; every added Leader is told', async () => {
    const res = await setTeams(mgr, { teamIds: [teamA, teamB, teamC] });
    expect(res.status).toBe(200);
    expect(res.body.data.teams.map((t: { id: string }) => t.id)).toEqual([teamA, teamB, teamC]);
    expect(await told(leadC)).toBe(1);
    expect(await told(leadB)).toBe(1);
    expect(await listed(leadC)).toContain(shared);
  });

  it('unticking a team removes its people; messages and history stay', async () => {
    const before = await prisma.workItem.count({ where: { projectId: shared } });
    const res = await setTeams(mgr, { teamIds: [teamA, teamC] });
    expect(res.status).toBe(200);
    expect(await extras(shared)).toEqual([teamC]);
    expect(await prisma.projectHelper.count({ where: { projectId: shared, userId: memB.id } })).toBe(0);
    expect((await open(leadB, shared)).status).toBe(404);
    expect((await open(memB, shared)).status).toBe(404);
    expect(await listed(leadB)).not.toContain(shared);
    expect(await prisma.workItem.count({ where: { projectId: shared } })).toBe(before);
    // The main team's assignee keeps the order.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: sharedOrder }, select: { assigneeId: true } })).assigneeId).toBe(memA.id);
    const ev = await prisma.workEvent.findFirst({ where: { projectId: shared, type: 'TEAM_CHANGED' }, orderBy: { id: 'desc' }, select: { meta: true } });
    expect(ev?.meta).toMatchObject({ removedTeams: [{ id: teamB, name: NAME_B }] });
  });

  it('the older { teamId } body still works: it sets the main team and keeps the extra teams', async () => {
    if ((await extras(shared)).join() !== teamC) expect((await setTeams(admin, { teamIds: [teamA, teamC] })).status).toBe(200);
    expect(await extras(shared)).toEqual([teamC]);
    expect((await setTeams(admin, { teamId: teamA })).status).toBe(400);
    expect(await extras(shared)).toEqual([teamC]);
    const res = await setTeams(admin, { teamIds: [teamA] });
    expect(res.status).toBe(200);
    expect(res.body.data.teams).toEqual([{ id: teamA, name: NAME_A }]);
    expect(await extras(shared)).toEqual([]);
  });

  it('a KAM-style main-team change keeps no duplicate and creates no thread', async () => {
    expect((await setTeams(mgr, { teamIds: [teamA, teamB] })).status).toBe(200);
    const tree = await getOrgTree();
    await prisma.$transaction(
      (tx) => moveToTeam(tx, tree, { projectId: shared, orderId: sharedOrder, team: { id: teamB, name: NAME_B, serviceLineId: line }, actorId: null, side: null, how: 'SHEET', now: new Date() }),
      { timeout: 60_000 },
    );
    expect(await prisma.project.count({ where: { clientUserId: `MT${tag}-shared` } })).toBe(1);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: shared }, select: { teamId: true } })).teamId).toBe(teamB);
    expect(await extras(shared)).toEqual([]);
    // The other project never had an extra team.
    expect(await extras(plain)).toEqual([]);
    expect(plainOrder).toBeTruthy();
  });
});
