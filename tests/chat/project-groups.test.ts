import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ sent: [] as { users: string[]; event: any }[] }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (users: string[], event: unknown) => {
    state.sent.push({ users, event });
  };
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { syncProjectGroup } from '../../src/modules/Conversation/projectGroup';
import { postIssueLine, postStatusLine } from '../../src/modules/Issue/issue.chat';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `C73-${tag}-${name}`, fullName: `Proj ${name}`, email: `c73-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let sales: U, head: U, deputy: U, a1: U, a2: U, outsider: U, sa: U, head2: U;
let teamId: string, team2Id: string, lineId: string, sourceId: string, projectId: string, orderNumber: string;
const created: { projects: string[] } = { projects: [] };

const makeProject = async (suffix: string, forTeam = teamId) => {
  const p = await prisma.project.create({
    data: {
      orderNumber: `C73-${tag}-${suffix}`,
      name: `Project C73-${tag}-${suffix}`,
      sourceId,
      rowHash: 'hash',
      salesPersonId: sales.id,
      orderDate: new Date('2026-01-01'),
      profileName: 'profile',
      clientUserId: 'client',
      deliveredBy: 'team',
      teamId: forTeam,
      serviceLineId: lineId,
      status: 'WIP',
      lastSyncedAt: new Date(),
    },
  });
  created.projects.push(p.id);
  return p;
};
const members = async (conversationId: string) =>
  (await prisma.conversationMember.findMany({ where: { conversationId, leftAt: null }, select: { userId: true } })).map((m) => m.userId).sort();
const groupOf = (id: string) => prisma.conversation.findUniqueOrThrow({ where: { projectId: id } });

beforeAll(async () => {
  [sales, head, deputy, a1, a2, outsider, sa, head2] = await Promise.all([
    mk('sales'),
    mk('head'),
    mk('deputy'),
    mk('a1'),
    mk('a2'),
    mk('outsider'),
    mk('sa', { systemRole: 'SUPER_ADMIN' }),
    mk('head2'),
  ]);
  const operation = await prisma.orgUnit.upsert({ where: { departmentKind: 'OPERATION' }, update: {}, create: { name: 'Operation', type: 'DEPARTMENT', departmentKind: 'OPERATION' } });
  const line = await prisma.orgUnit.create({ data: { name: `C73 line ${tag}`, type: 'SERVICE_LINE', parentId: operation.id } });
  lineId = line.id;
  teamId = (await prisma.orgUnit.create({ data: { name: `C73 team ${tag}`, type: 'TEAM', parentId: lineId } })).id;
  team2Id = (await prisma.orgUnit.create({ data: { name: `C73 team2 ${tag}`, type: 'TEAM', parentId: lineId } })).id;
  await prisma.membership.createMany({
    data: [
      { userId: head.id, unitId: teamId, position: 'HEAD' },
      { userId: deputy.id, unitId: teamId, position: 'DEPUTY' },
      { userId: a1.id, unitId: teamId },
      { userId: a2.id, unitId: teamId },
      { userId: head2.id, unitId: team2Id, position: 'HEAD' },
    ],
  });
  await prisma.userToolPermission.create({ data: { userId: head.id, permission: 'ISSUE_CREATE' } });
  invalidateOrgTree();
  const month = new Date(Date.UTC(1600 + Math.floor(Math.random() * 900), Math.floor(Math.random() * 12), 1));
  sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: `C73-${tag}`, tabName: 'tab', createdById: sales.id } })).id;
  const p = await makeProject('main');
  projectId = p.id;
  orderNumber = p.orderNumber;
}, 60_000);

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C73-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { projectId: { in: created.projects } } });
  await prisma.issueEntry.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: created.projects } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.userToolPermission.deleteMany({ where: { userId: { in: ids } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: [teamId, team2Id] } } });
  await prisma.orgUnit.deleteMany({ where: { id: lineId } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
}, 60_000);

describe('group creation', () => {
  it('creates the group with the sales person and the whole team (ADR 0019)', async () => {
    const result = await syncProjectGroup(projectId);
    const g = await groupOf(projectId);
    expect(result?.conversationId).toBe(g.id);
    expect(g).toMatchObject({ type: 'PROJECT', name: `Project ${orderNumber}`, createdById: sales.id });
    expect(await members(g.id)).toEqual([sales.id, head.id, deputy.id, a1.id, a2.id].sort());
    // Running it again changes nothing.
    const again = await syncProjectGroup(projectId);
    expect(again).toMatchObject({ added: [], removed: [] });
    expect(await prisma.conversation.count({ where: { projectId } })).toBe(1);
  });

  it('shows the group only to its members', async () => {
    const g = await groupOf(projectId);
    const ok = await request(app).get(`/api/v1/conversations/project/${projectId}`).set(auth(sales.id));
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ id: g.id, type: 'PROJECT', projectId });
    expect((await request(app).get(`/api/v1/conversations/project/${projectId}`).set(auth(outsider.id))).status).toBe(404);
    expect((await request(app).get(`/api/v1/conversations/project/${projectId}`).set(auth(sa.id))).status).toBe(404);
    expect((await request(app).get(`/api/v1/conversations/project/${randomUUID()}`).set(auth(sales.id))).status).toBe(404);
  });
});

describe('members follow assignments', () => {
  it('assigning or unassigning a team member changes nothing: the whole team is in the group already (ADR 0019)', async () => {
    const g = await groupOf(projectId);
    const put = await request(app).put(`/api/v1/projects/${projectId}/assignees/${a1.id}`).set(auth(head.id));
    expect(put.status).toBe(200);
    expect(await members(g.id)).toContain(a1.id);
    expect((await request(app).get(`/api/v1/conversations/${g.id}`).set(auth(a1.id))).status).toBe(200);

    const del = await request(app).delete(`/api/v1/projects/${projectId}/assignees/${a1.id}`).set(auth(head.id));
    expect(del.status).toBe(200);
    expect(await members(g.id)).toContain(a1.id);
    expect((await request(app).get(`/api/v1/conversations/${g.id}`).set(auth(a1.id))).status).toBe(200);
  });

  it('adds the new team when the order moves, and removes nobody (ADR 0032)', async () => {
    const p = await makeProject('moved');
    const first = await syncProjectGroup(p.id);
    expect(await members(first!.conversationId)).toEqual([sales.id, head.id, deputy.id, a1.id, a2.id].sort());
    await prisma.project.update({ where: { id: p.id }, data: { teamId: team2Id } });
    const moved = await syncProjectGroup(p.id);
    expect(moved).toMatchObject({ added: [head2.id], removed: [] });
    expect(await members(first!.conversationId)).toEqual([sales.id, head.id, deputy.id, a1.id, a2.id, head2.id].sort());

    // A blocked person cannot log in or read anything; the sync does not need to take them out.
    await prisma.user.update({ where: { id: head2.id }, data: { accountStatus: 'BLOCKED' } });
    expect(await syncProjectGroup(p.id)).toMatchObject({ added: [], removed: [] });
    await prisma.user.update({ where: { id: head2.id }, data: { accountStatus: 'ACTIVE' } });
  });

  it('keeps to 30 members, sales person and Leaders first', async () => {
    const p = await makeProject('big');
    const crowd = await Promise.all(Array.from({ length: 32 }, (_, i) => mk(`crowd${i}`)));
    await prisma.membership.createMany({ data: crowd.map((u) => ({ userId: u.id, unitId: teamId })) });
    await prisma.projectAssignee.createMany({ data: crowd.map((u) => ({ projectId: p.id, userId: u.id, assignedById: head.id })) });
    const r = await syncProjectGroup(p.id);
    const list = await members(r!.conversationId);
    expect(list).toHaveLength(30);
    expect(list).toEqual(expect.arrayContaining([sales.id, head.id, deputy.id]));
  });
});

describe('hand edits (ADR 0032)', () => {
  it('any member adds anyone; the sync keeps them; only hand-added people can be removed or leave', async () => {
    // The small second team, so the group has room: its members are the sales person and head2.
    const p = await makeProject('hand');
    await prisma.project.update({ where: { id: p.id }, data: { teamId: team2Id } });
    const g = (await syncProjectGroup(p.id))!;
    expect(await members(g.conversationId)).toEqual([sales.id, head2.id].sort());
    const base = `/api/v1/conversations/${g.conversationId}`;

    // A plain member (not an Owner or Admin) adds someone from outside the order.
    expect((await request(app).post(`${base}/members`).set(auth(head2.id)).send({ userIds: [outsider.id] })).status).toBe(200);
    expect((await request(app).get(base).set(auth(outsider.id))).status).toBe(200);
    expect((await request(app).post(`${base}/members`).set(auth(head2.id)).send({ userIds: [outsider.id] })).status).toBe(409);
    // A later sync (an issue, a status change, the KAM sync) keeps them.
    expect(await syncProjectGroup(p.id)).toMatchObject({ added: [], removed: [] });
    expect(await members(g.conversationId)).toContain(outsider.id);

    // The member view says who was added by hand.
    const view = (await request(app).get(base).set(auth(sales.id))).body.data.members as { userId: string; addedByHand: boolean }[];
    expect(view.find((m) => m.userId === outsider.id)?.addedByHand).toBe(true);
    expect(view.find((m) => m.userId === head2.id)?.addedByHand).toBe(false);

    // System-added people cannot be removed by hand, nor leave.
    expect((await request(app).delete(`${base}/members/${head2.id}`).set(auth(sales.id))).status).toBe(403);
    expect((await request(app).post(`${base}/leave`).set(auth(head2.id))).status).toBe(403);
    // Renaming stays with normal groups; hiding went with one-to-one chats.
    expect((await request(app).patch(base).set(auth(head2.id)).send({ name: 'Mine' })).status).toBe(403);
    expect((await request(app).put(`${base}/hide`).set(auth(head2.id)).send({ hidden: true })).status).toBe(404);

    // Any member removes someone added by hand.
    expect((await request(app).delete(`${base}/members/${outsider.id}`).set(auth(sales.id))).status).toBe(200);
    expect((await request(app).get(base).set(auth(outsider.id))).status).toBe(404);

    // Someone added by hand may leave.
    expect((await request(app).post(`${base}/members`).set(auth(sales.id)).send({ userIds: [outsider.id] })).status).toBe(200);
    expect((await request(app).post(`${base}/leave`).set(auth(outsider.id))).status).toBe(200);
    expect(await members(g.conversationId)).not.toContain(outsider.id);

    // Someone who is not a member adds nobody.
    expect((await request(app).post(`${base}/members`).set(auth(a1.id)).send({ userIds: [outsider.id] })).status).toBe(404);
  });
});

describe('issue lines', () => {
  it('posts one SYSTEM line when an issue is raised on the project', async () => {
    const g = await groupOf(projectId);
    const res = await request(app)
      .post('/api/v1/issues')
      .set(auth(head.id))
      .send({ orderNumber, summary: 'Client sent new files late', riskLevel: 'HIGH' });
    expect(res.status).toBe(201);
    const lines = await prisma.message.findMany({ where: { conversationId: g.id, type: 'SYSTEM' } });
    expect(lines).toHaveLength(1);
    expect(lines[0].body).toContain(orderNumber);
    expect(lines[0].body).toContain('Client sent new files late');
    expect(lines[0].body).toContain('high risk');
    expect(lines[0].senderId).toBe(head.id);

    const after = await prisma.conversation.findUniqueOrThrow({ where: { id: g.id } });
    expect(after.lastMessageId).toBe(lines[0].id);
    const sm = await prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: g.id, userId: sales.id } } });
    expect(sm.unreadCount).toBeGreaterThanOrEqual(1);
    expect(state.sent.some((s) => s.event.type === 'message' && s.event.message.type === 'SYSTEM')).toBe(true);

    // Posting the same issue's line again makes no second line.
    const issue = await prisma.issueEntry.findFirstOrThrow({ where: { createdById: head.id } });
    await postIssueLine(issue);
    expect(await prisma.message.count({ where: { conversationId: g.id, type: 'SYSTEM' } })).toBe(1);
  });

  it('cannot be edited or deleted by anyone, even the group Owner or the author', async () => {
    const g = await groupOf(projectId);
    const line = await prisma.message.findFirstOrThrow({ where: { conversationId: g.id, type: 'SYSTEM' } });
    for (const who of [head, sales, deputy]) {
      expect((await request(app).patch(`/api/v1/messages/${line.id}`).set(auth(who.id)).send({ body: 'changed' })).status).toBe(403);
      expect((await request(app).delete(`/api/v1/messages/${line.id}`).set(auth(who.id))).status).toBe(403);
    }
    expect((await prisma.message.findUniqueOrThrow({ where: { id: line.id } })).deletedAt).toBeNull();
  });

  it('posts nothing for an issue with no project', async () => {
    const before = await prisma.message.count({ where: { type: 'SYSTEM', sender: { employeeId: { startsWith: `C73-${tag}-` } } } });
    await postIssueLine({ id: randomUUID(), projectId: null, orderNumber: 'X', summary: 's', riskLevel: 'LOW', createdById: head.id });
    expect(await prisma.message.count({ where: { type: 'SYSTEM', sender: { employeeId: { startsWith: `C73-${tag}-` } } } })).toBe(before);
  });

  it('posts one line when an issue status changes, once per version, and never throws', async () => {
    const g = await groupOf(projectId);
    const issueId = randomUUID();
    const input = { issueId, projectId, orderNumber, actorId: head.id, from: 'WIP', to: 'RESOLVED', note: 'Client confirmed the file', version: 3 };
    const count = () => prisma.message.count({ where: { conversationId: g.id, type: 'SYSTEM', clientId: { startsWith: `issue-${issueId}` } } });
    await postStatusLine(input);
    await postStatusLine(input);
    expect(await count()).toBe(1);
    const line = await prisma.message.findFirstOrThrow({ where: { conversationId: g.id, clientId: `issue-${issueId}-v3` } });
    expect(line.body).toContain('from WIP to Resolved: Client confirmed the file');
    await postStatusLine({ ...input, version: 4, from: 'RESOLVED', to: 'OPEN' });
    expect(await count()).toBe(2);
    // No project, or a chat problem: nothing is posted and nothing throws.
    await postStatusLine({ ...input, projectId: null, version: 5 });
    await expect(postStatusLine({ ...input, actorId: randomUUID(), version: 6 })).resolves.toBeUndefined();
    expect(await count()).toBe(2);
  });
});
