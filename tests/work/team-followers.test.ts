import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0096: after a project moves to another Operation team, the old team's people on it (the order's assignee and
// the helpers) keep the thread: they see it, act for Operation, find it in My tickets and hear its notices, until they
// press Leave thread. The old team's other people lose it as before.

const sent = vi.hoisted(() => [] as { ids: string[]; event: Record<string, unknown> }[]);

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: unknown) => {
    sent.push({ ids, event: event as Record<string, unknown> });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { onMemberMoved } from '../../src/modules/Membership/membership.hooks';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `TF-${tag}-${name}`, fullName: name, email: `tf-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nusrat: U, sumaiya: U, imran: U, manager: U, outsider: U, otherHead: U, lina: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let crafters = '';
let otherOps = '';
let profileId = '';
let order = '';
let line = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

beforeAll(async () => {
  [nusrat, sumaiya, imran, manager, outsider, otherHead, lina, admin, viewer] = await Promise.all([
    mk('Nusrat'), mk('Sumaiya'), mk('Imran'), mk('Manager'), mk('Outsider'), mk('Otherhead'), mk('Lina'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  line = opsLine;
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const salesTeam = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `tf ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  profileId = (await prisma.profile.create({ data: { name: `tf_${tag}`, nameKey: `tf_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `TF-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `tf_${tag}`, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', profileId, teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `TF-${tag}-1`, orderNumber: `TF-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
  // Nusrat works the order; Sumaiya helps; Imran (the old Lead) and the rest of Crafters are not linked.
  await prisma.order.update({ where: { id: order }, data: { assigneeId: nusrat.id, deliveredByTeamId: crafters } });
  await prisma.projectHelper.create({ data: { projectId: harbor, userId: sumaiya.id, addedById: imran.id } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `TF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'PROJECT_HELPER', entityId: harbor } });
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  await prisma.projectFollower.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.auditLog.deleteMany({ where: { entityId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: harbor }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workProjectRead.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const say = (as: U, text: string) => post(as, `/work/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: text, attachments: [], readyToShare: false });
const inProjects = async (as: U) => {
  const res = await get(as, '/work/my-tickets?filter=PROJECTS');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data.rows as { projectId: string }[]).some((r) => r.projectId === harbor);
};

describe('ADR 0106 · the old team and a team change; threads kept under ADR 0096', () => {
  it('before the move: Nusrat, Sumaiya and Imran all see it', async () => {
    for (const u of [nusrat, sumaiya, imran]) expect((await get(u, `/work/projects/${harbor}`)).status).toBe(200);
  });

  it('ADR 0106: the Manager moves it: the old Lead, the assignee and the helper lose it at once, the new Lead gets it', async () => {
    const res = await request(app).patch(`/api/v1/work/projects/${harbor}/team`).set(auth(manager.id)).send({ teamId: otherOps });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await prisma.projectFollower.count({ where: { projectId: harbor } })).toBe(0);
    expect(await prisma.projectHelper.count({ where: { projectId: harbor } })).toBe(0);
    for (const u of [imran, nusrat, sumaiya]) {
      expect((await get(u, `/work/projects/${harbor}`)).status).toBe(404);
      expect((await say(u, 'Am I still here')).status).toBe(404);
    }
    const lead = await get(otherHead, `/work/projects/${harbor}`);
    expect(lead.status).toBe(200);
    expect(lead.body.data.canLeave).toBe(false);
  });

  it('someone who kept a thread before ADR 0106 sees it, can leave it, posts for Operation, finds it in My tickets and hears new messages', async () => {
    await prisma.projectFollower.createMany({ data: [nusrat, sumaiya].map((u) => ({ projectId: harbor, userId: u.id, fromTeamId: crafters })) });
    const view = await get(nusrat, `/work/projects/${harbor}`);
    expect(view.status).toBe(200);
    expect(view.body.data).toMatchObject({ canLeave: true, mySide: 'OPERATION' });
    const posted = await say(nusrat, 'Still working on the header');
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect((await prisma.workItem.findFirstOrThrow({ where: { projectId: harbor, createdById: nusrat.id }, select: { fromSide: true } })).fromSide).toBe('OPERATION');
    expect(await inProjects(nusrat)).toBe(true);
    // Sales writes: the follower hears it like the rest of Operation.
    await prisma.notification.deleteMany({ where: { recipientId: sumaiya.id } });
    expect((await say(lina, 'Client asks for the header')).status).toBe(200);
    expect(await prisma.notification.count({ where: { recipientId: sumaiya.id } })).toBeGreaterThan(0);
  });

  it('ADR 0102 §16: a follower does not see the issues of the moved project; the new Lead does', async () => {
    const issue = await prisma.issueEntry.create({ data: { orderNumber: `TF-${tag}-1`, projectId: harbor, clientName: 'Harbor', summary: 'Late reply', serviceLineId: line, teamId: otherOps, createdById: lina.id }, select: { id: true } });
    const seen = async (as: U) => ((await get(as, '/work/issues?filter=open&page=1&limit=50')).body.data.items as { id: string }[]).some((i) => i.id === issue.id);
    const badge = async (as: U) => (await get(as, '/work/counts')).body.data.openIssues as number;
    expect(await seen(nusrat)).toBe(false);
    expect(await badge(nusrat)).toBe(0);
    expect(await seen(otherHead)).toBe(true);
    expect(await badge(otherHead)).toBe(1);
    await prisma.issueEntry.delete({ where: { id: issue.id } });
  });

  it('Leave thread: the access goes, the thread says who left, and only a follower can leave', async () => {
    const res = await post(sumaiya, `/work/projects/${harbor}/leave`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('You left the thread.');
    expect((await get(sumaiya, `/work/projects/${harbor}`)).status).toBe(404);
    expect(await inProjects(sumaiya)).toBe(false);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: harbor, type: 'THREAD_LEFT' }, orderBy: { id: 'desc' } });
    expect(ev).toMatchObject({ actorId: sumaiya.id, itemId: null });
    expect(ev.meta).toMatchObject({ line: 'Sumaiya left the thread' });
    // Leaving twice, or someone who never kept it, is refused; Nusrat still has it.
    expect((await post(sumaiya, `/work/projects/${harbor}/leave`)).status).toBe(404);
    expect((await post(otherHead, `/work/projects/${harbor}/leave`)).status).toBe(404);
    expect((await get(nusrat, `/work/projects/${harbor}`)).status).toBe(200);
  });
});

const del = (as: U, path: string) => request(app).delete(`/api/v1${path}`).set(auth(as.id));

describe('ADR 0097 · followers after a team change', () => {
  it('§11: a follower sends messages only; Draft and Delivery belong to the new team', async () => {
    const draft = await post(nusrat, `/work/projects/${harbor}/items`, { kind: 'WORK_UPDATE', updateType: 'DRAFT', body: 'Header draft attached', attachments: [], readyToShare: false });
    expect(draft.status, JSON.stringify(draft.body)).toBe(403);
    expect((await say(nusrat, 'One more note here')).status).toBe(200);
  });

  it('§12: the new Lead sees the followers and removes one; others may not', async () => {
    const view = await get(otherHead, `/work/projects/${harbor}`);
    expect(view.body.data.canRemoveFollowers).toBe(true);
    expect(view.body.data.followers).toEqual([{ userId: nusrat.id, name: 'Nusrat' }]);
    expect((await get(nusrat, `/work/projects/${harbor}`)).body.data.canRemoveFollowers).toBe(false);
    // Someone who cannot see the project gets 404; a follower, who sees it, gets 403.
    for (const u of [outsider, viewer]) expect([403, 404]).toContain((await del(u, `/work/projects/${harbor}/followers/${nusrat.id}`)).status);
    expect((await del(nusrat, `/work/projects/${harbor}/followers/${nusrat.id}`)).status).toBe(403);
    const res = await del(otherHead, `/work/projects/${harbor}/followers/${nusrat.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await get(nusrat, `/work/projects/${harbor}`)).status).toBe(404);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: harbor, type: 'THREAD_LEFT', actorId: otherHead.id } });
    expect(ev.meta).toMatchObject({ line: 'Nusrat was removed from the thread by Otherhead' });
    expect((await del(otherHead, `/work/projects/${harbor}/followers/${nusrat.id}`)).status).toBe(404);
  });

  it('§9/§10: moving out of the old team, or a blocked account, ends the kept thread', async () => {
    await prisma.projectFollower.createMany({ data: [{ projectId: harbor, userId: nusrat.id, fromTeamId: crafters }, { projectId: harbor, userId: sumaiya.id, fromTeamId: crafters }], skipDuplicates: true });
    await prisma.$transaction((tx) => onMemberMoved(tx, { userId: nusrat.id, fromUnitId: crafters, toUnitId: otherOps, actorId: admin.id }));
    expect(await prisma.projectFollower.count({ where: { projectId: harbor, userId: nusrat.id } })).toBe(0);
    const blocked = await post(admin, `/users/${sumaiya.id}/block`, { reason: 'left the company' });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
    expect(await prisma.projectFollower.count({ where: { projectId: harbor, userId: sumaiya.id } })).toBe(0);
  });
});
