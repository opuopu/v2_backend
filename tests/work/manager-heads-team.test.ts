import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// An Operations Manager (Head of a service line) who is also the Lead (Head) of a team: one team inside their own
// line, one in another line. They get the Manager screens (flowRoleOf picks OPS_MANAGER) and still do the Lead work of
// both teams: the Lead parts of the dashboard, assign, helpers, board moves, QC and issues. A team of the other line
// that they do not head stays closed. Real database; assertions look only at this file's rows.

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
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `MHT-${tag}-${name}`, fullName: `${name} ${tag}`, email: `mht-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });
const get = (who: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(who.id));
const post = (who: U, path: string, body: object) => request(app).post(`/api/v1${path}`).set(auth(who.id)).send(body);

const DAY = 24 * 3600_000;
const ALL = { matchesRequest: true, linksWork: true, checkedDevices: true, messageClear: true };
let roni: U, asha: U, bilal: U, karim: U, dina: U;
const units: string[] = [];
let lineA = '', lineB = '', teamIn = '', teamOut = '', teamFar = '';
type P = { id: string; orderId: string; issueId: string };
let pIn: P, pOut: P, pFar: P;

const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const project = async (name: string, teamId: string, line: string): Promise<P> => {
  const id = (
    await prisma.project.create({
      data: { orderNumber: `MHT-${tag}-${name}`, rowHash: 'h', profileName: `mht_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`, teamId, serviceLineId: line, status: 'WIP', lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
  const order = await prisma.order.create({
    data: { projectId: id, orderKey: `MHT-${tag}-${name}`, orderNumber: `MHT-${tag}-${name}`, kamStatus: 'WIP', deliveredByTeamId: teamId, opsStage: 'TODO', deadlineAt: new Date(Date.now() + 5 * DAY) },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  const issue = await prisma.issueEntry.create({
    data: { orderNumber: `MHT-${tag}-${name}`, projectId: id, clientName: `${name} ${tag}`, summary: `Wrong colours ${name} ${tag}`, serviceLineId: line, teamId, createdById: karim.id },
    select: { id: true },
  });
  return { id, orderId: order.id, issueId: issue.id };
};
const issueVersion = async (id: string) => (await prisma.issueEntry.findUniqueOrThrow({ where: { id }, select: { version: true } })).version;
const toWip = async (who: U, id: string) => post(who, `/issues/${id}/status`, { status: 'WIP', note: 'Looking into it', version: await issueVersion(id), attachments: [] });

beforeAll(async () => {
  [roni, asha, bilal, karim, dina] = await Promise.all([mk('Roni'), mk('Asha'), mk('Bilal'), mk('Karim'), mk('Dina')]);
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  const ops = found?.id ?? (await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  if (!found) units.push(ops);
  lineA = await unit('Web line', 'SERVICE_LINE', ops);
  lineB = await unit('Design line', 'SERVICE_LINE', ops);
  teamIn = await unit('Web team', 'TEAM', lineA);
  teamOut = await unit('SMM and Graphics', 'TEAM', lineB);
  teamFar = await unit('Video team', 'TEAM', lineB);
  await prisma.membership.createMany({
    data: [
      { userId: roni.id, unitId: lineA, position: 'HEAD' },
      { userId: roni.id, unitId: teamIn, position: 'HEAD' },
      { userId: roni.id, unitId: teamOut, position: 'HEAD' },
      { userId: asha.id, unitId: teamIn },
      { userId: bilal.id, unitId: teamOut },
      { userId: karim.id, unitId: teamFar, position: 'HEAD' },
      { userId: dina.id, unitId: teamFar },
    ],
  });
  await prisma.userToolPermission.createMany({ data: [roni, karim].map((u) => ({ userId: u.id, permission: 'ISSUE_UPDATE' as const })) });
  invalidateOrgTree();
  pIn = await project('inside', teamIn, lineA);
  pOut = await project('outside', teamOut, lineB);
  pFar = await project('far', teamFar, lineB);
});

afterAll(async () => {
  const ids = [pIn?.id, pOut?.id, pFar?.id].filter(Boolean) as string[];
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MHT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((t) => t.id);
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ids, ...orderIds, ...ticketIds] } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.userToolPermission.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('an Operations Manager who also heads a team', () => {
  it('gets the Manager screens with the Lead parts of the teams they head', async () => {
    const res = await get(roni, '/flow/overview');
    expect(res.status).toBe(200);
    const o = res.body.data;
    expect(o.role).toBe('OPS_MANAGER');
    expect(o.lead.teams.map((t: { id: string }) => t.id).sort()).toEqual([teamIn, teamOut].sort());
    expect(o.lead.needsMember).toBe(2);
    const cards = o.assignMember.map((c: { orderId: string }) => c.orderId);
    expect(cards).toEqual(expect.arrayContaining([pIn.orderId, pOut.orderId]));
    expect(cards).not.toContain(pFar.orderId);
    expect(o.members.map((m: { id: string }) => m.id)).toEqual(expect.arrayContaining([roni.id, asha.id, bilal.id]));
    expect(o.members.map((m: { id: string }) => m.id)).not.toContain(dina.id);
    const issues = o.issuesToResolve.map((i: { issueId: string }) => i.issueId);
    expect(issues).toEqual(expect.arrayContaining([pIn.issueId, pOut.issueId]));
    expect(issues).not.toContain(pFar.issueId);
    // The team they head outside their line sits with the teams they manage.
    expect(o.teams.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining([teamIn, teamOut]));
    expect(o.teams.map((t: { id: string }) => t.id)).not.toContain(teamFar);
  });

  it("a plain Lead's dashboard has no Manager lead part", async () => {
    const o = (await get(karim, '/flow/overview')).body.data;
    expect(o.role).toBe('OPS_LEADER');
    expect(o.lead).toBeNull();
  });

  it('the order page offers the Lead actions on both teams, none on a team they do not head', async () => {
    for (const p of [pIn, pOut]) {
      const res = await get(roni, `/flow/projects/${p.id}`);
      expect(res.status).toBe(200);
      expect(res.body.data.can.assignMember).toBe(true);
    }
    expect((await get(roni, `/flow/projects/${pFar.id}`)).status).toBe(404);
  });

  it('assigns and adds helpers on both teams; refused on the other team', async () => {
    expect((await post(roni, `/work/orders/${pIn.orderId}/assign`, { assigneeId: asha.id })).status).toBe(200);
    expect((await post(roni, `/work/orders/${pOut.orderId}/assign`, { assigneeId: bilal.id })).status).toBe(200);
    expect((await post(roni, `/work/orders/${pFar.orderId}/assign`, { assigneeId: dina.id })).status).toBe(403);
    expect((await post(roni, `/work/projects/${pOut.id}/helpers`, { userId: roni.id })).status).not.toBe(403);
    expect((await post(roni, `/work/projects/${pFar.id}/helpers`, { userId: dina.id })).status).toBe(403);
  });

  it('moves cards on the board of the team outside their line; refused on the other team', async () => {
    const board = await get(roni, '/work/board');
    expect(board.status).toBe(200);
    expect((await post(roni, `/work/orders/${pOut.orderId}/stage`, { stage: 'IN_PROGRESS' })).status).toBe(200);
    expect((await post(roni, `/work/orders/${pFar.orderId}/stage`, { stage: 'IN_PROGRESS' })).status).toBe(403);
  });

  it('passes QC on the team outside their line; refused on the other team', async () => {
    await prisma.order.update({ where: { id: pOut.orderId }, data: { opsStage: 'QC', assigneeId: bilal.id } });
    await prisma.order.update({ where: { id: pFar.orderId }, data: { opsStage: 'QC', assigneeId: dina.id } });
    expect((await get(roni, `/flow/projects/${pOut.id}`)).body.data.can.checkQc).toBe(true);
    const list = await get(roni, '/work/qc');
    expect(list.status).toBe(200);
    const listed = (list.body.data.orders as { orderId: string }[]).map((r) => r.orderId);
    expect(listed).toContain(pOut.orderId);
    expect(listed).not.toContain(pFar.orderId);
    expect((await post(roni, `/work/orders/${pFar.orderId}/qc-pass`, { checklist: ALL })).status).toBe(403);
    expect((await post(roni, `/work/orders/${pOut.orderId}/qc-pass`, { checklist: ALL })).status).toBe(200);
  });

  it('moves the issues of both teams; not those of the other team', async () => {
    expect((await toWip(roni, pIn.issueId)).status).toBe(200);
    expect((await toWip(roni, pOut.issueId)).status).toBe(200);
    expect([403, 404]).toContain((await toWip(roni, pFar.issueId)).status);
  });
});
