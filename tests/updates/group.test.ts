import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-153 / ADR 0031: an update on an order with a project group is posted there as an ordinary message from
// its author. There is no card; the buttons live only on My Work.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Message/systemMessage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/Message/systemMessage')>();
  return { ...actual, postSystemMessage: vi.fn(actual.postSystemMessage) };
});

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { postSystemMessage } from '../../src/modules/Message/systemMessage';

const tag = randomUUID().slice(0, 8);
const order = (n: string) => `UC-${tag}-${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `UC-${tag}-${name}`, fullName: `Card ${name}`, email: `uc-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, s1: U, s1b: U, s2: U, op: U, outsider: U, viewer: U;
const made: { depts: string[]; units: string[]; sources: string[]; conversations: string[] } = { depts: [], units: [], sources: [], conversations: [] };
let profile1: string;
let group: string;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.depts.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const move = (as: U, id: string, m: string, body: object = {}) => post(as, `/updates/${id}/${m}`, body);
const groupOf = (as: U, id: string) => get(as, `/updates/${id}/group`);
const create = async (as: U, n: string, client = n) => {
  const res = await post(as, '/update-sheet', {
    profileId: profile1,
    clientName: `secret-client-${tag}-${client}`,
    orderNumber: order(n),
    updateTo: 'ORDER_PAGE_UPDATE',
    message: '<p>Logo draft is ready</p>',
  });
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const cardMessageId = async (id: string) =>
  (await prisma.updateSheetEntry.findUniqueOrThrow({ where: { id }, select: { cardMessageId: true } })).cardMessageId;
const groupMessages = () => prisma.message.findMany({ where: { conversationId: group }, orderBy: { id: 'asc' }, select: { id: true, body: true, clientId: true, type: true, replyToId: true } });

beforeAll(async () => {
  [admin, s1, s1b, s2, op, outsider, viewer] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('s1'),
    mk('s1b'),
    mk('s2'),
    mk('op'),
    mk('outsider'),
    mk('viewer', { systemRole: 'VIEWER' }),
  ]);
  const sales = await dept('SALES');
  const ops = await dept('OPERATION');
  const team1 = await unit('Sales team 1', 'TEAM', sales);
  const team2 = await unit('Sales team 2', 'TEAM', sales);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const opsTeam = await unit('Ops team', 'TEAM', opsLine);
  const opsTeam2 = await unit('Ops team 2', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: s1.id, unitId: team1 },
      { userId: s1b.id, unitId: team1 },
      { userId: s2.id, unitId: team2 },
      { userId: op.id, unitId: opsTeam },
      { userId: outsider.id, unitId: opsTeam2 },
    ],
  });
  await prisma.userToolPermission.create({ data: { userId: op.id, permission: 'UPDATE_SHEET_CREATE', grantedById: admin.id } });
  invalidateOrgTree();

  profile1 = (await prisma.profile.create({ data: { name: `uc_${tag}_one`, salesTeamId: team1 }, select: { id: true } })).id;
  const year = 2400 + Math.floor(Math.random() * 500);
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(year, 1, 1)), spreadsheetId: 'x', tabName: `uc ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  const project = (n: string) =>
    prisma.project
      .create({
        data: {
          orderNumber: order(n), sourceId, rowHash: n, profileName: `uc_${tag}_${n}`, profileId: profile1, clientUserId: `c-${tag}`,
          deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'),
          lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  const [withGroup] = await Promise.all([project('g1'), project('g2'), project('g3'), project('g4'), project('nogroup')]);
  // One group for order g1; orders g2-g4 share it through their own conversations below.
  const mkGroup = async (projectId: string) => {
    const c = await prisma.conversation.create({ data: { type: 'PROJECT', name: `uc ${tag}`, projectId, createdById: admin.id }, select: { id: true } });
    made.conversations.push(c.id);
    await prisma.conversationMember.createMany({ data: [op, s1, outsider, viewer].map((u) => ({ conversationId: c.id, userId: u.id })) });
    return c.id;
  };
  group = await mkGroup(withGroup);
  for (const n of ['g2', 'g3', 'g4']) {
    const p = await prisma.project.findUniqueOrThrow({ where: { orderNumber: order(n) }, select: { id: true } });
    await mkGroup(p.id);
  }
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `UC-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.message.deleteMany({ where: { conversationId: { in: made.conversations } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: made.conversations } } });
  await prisma.conversation.deleteMany({ where: { id: { in: made.conversations } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateSheetEntry.deleteMany({ where: { orderNumber: { startsWith: `UC-${tag}-` } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `UC-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `uc_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.userToolPermission.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('in the group', () => {
  it('is an ordinary message from the author, with no card and no sent line', async () => {
    const e = await create(op, 'g1');
    const msgId = await cardMessageId(e.id);
    expect(msgId).not.toBeNull();
    const msg = (await groupMessages()).find((m) => m.id === msgId);
    expect(msg).toMatchObject({ type: 'TEXT', body: 'Logo draft is ready', replyToId: null });
    expect(msg?.clientId.startsWith('upd-card-')).toBe(false);

    const sent = await move(s1, e.id, 'sent');
    expect(sent.status).toBe(200);
    expect(sent.body.data.waitingOn).toBe('DONE');
    expect((await groupMessages()).some((m) => m.clientId.startsWith(`upd-sent-`))).toBe(false);

    // Operation's next answer on the reopened thread is a second plain message.
    const again = await move(op, e.id, 'answer', { message: '<p>Final logo attached</p>' });
    expect(again.status).toBe(200);
    expect((await groupMessages()).filter((m) => m.type === 'TEXT').map((m) => m.body)).toEqual(['Logo draft is ready', 'Final logo attached']);
  });

  it('has no card route any more', async () => {
    const e = await create(op, 'g2');
    expect((await get(s1, `/updates/${e.id}/card`)).status).toBe(404);
  });
});

describe('where the discussion is', () => {
  it('a group member in scope gets the group and the newest update message', async () => {
    const e = await create(op, 'g3');
    const res = await groupOf(s1, e.id);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ group: { member: true, conversationId: expect.any(String), messageId: (await cardMessageId(e.id))!.toString() } });
  });

  it('a group member outside the scope gets nothing and cannot act or reply', async () => {
    const e = await create(op, 'g2', 'scope');
    expect((await groupOf(outsider, e.id)).status).toBe(404);
    expect((await move(outsider, e.id, 'sent')).status).toBe(404);
    expect((await post(outsider, `/updates/${e.id}/reply`, { body: 'hi', clientId: `c-${tag}-out` })).status).toBe(404);
    expect((await groupOf(s2, e.id)).status).toBe(404);
  });

  it('a Viewer cannot reply, and the wrong side gets 409', async () => {
    const e = await create(op, 'g3', 'viewer');
    expect((await move(op, e.id, 'sent')).status).toBe(409);
    expect((await move(viewer, e.id, 'sent')).status).toBe(403);
    expect((await post(viewer, `/updates/${e.id}/reply`, { body: 'hi', clientId: `c-${tag}-viewer` })).status).toBe(403);
  });

  it('a person in scope but not in the group cannot read or post group messages', async () => {
    const e = await create(op, 'g4');
    expect((await groupOf(s1b, e.id)).body.data).toEqual({ group: { member: false, conversationId: null, messageId: null } });
    const before = await prisma.message.count({ where: { conversationId: { in: made.conversations } } });
    const refused = await post(s1b, `/updates/${e.id}/reply`, { body: 'let me in', clientId: `c-${tag}-s1b` });
    expect(refused.status).toBe(403);
    expect(await prisma.message.count({ where: { conversationId: { in: made.conversations } } })).toBe(before);
    expect(await prisma.conversationMember.count({ where: { userId: s1b.id } })).toBe(0);

    // A member's reply is an ordinary group message, not a reply, and is not copied into the history.
    const activities = await prisma.updateActivity.count({ where: { entryId: e.id } });
    const ok = await post(s1, `/updates/${e.id}/reply`, { body: 'Client asked for the ETA', clientId: `c-${tag}-s1-reply` });
    expect(ok.status).toBe(201);
    expect(ok.body.data.kind).toBe('message');
    expect(ok.body.data.message.replyToId ?? null).toBeNull();
    expect(await prisma.updateActivity.count({ where: { entryId: e.id } })).toBe(activities);
  });

  it('keeps the reply on the update itself when the order has no group', async () => {
    const e = await create(op, 'nogroup');
    expect(await cardMessageId(e.id)).toBeNull();
    expect((await groupOf(s1, e.id)).body.data).toEqual({ group: null });
    const res = await post(s1, `/updates/${e.id}/reply`, { body: 'Noted', clientId: `c-${tag}-nogroup` });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ kind: 'comment', comment: { type: 'COMMENT', content: 'Noted' } });
  });
});

describe('a chat failure', () => {
  it('never fails the create or the move', async () => {
    const mocked = vi.mocked(postSystemMessage);
    mocked.mockRejectedValueOnce(new Error('chat down'));
    const e = await create(op, 'g1', 'fail1');
    expect(await cardMessageId(e.id)).toBeNull();
    expect((await move(s1, e.id, 'sent')).status).toBe(200);
    mocked.mockRejectedValueOnce(new Error('chat down'));
    const again = await move(op, e.id, 'answer', { message: '<p>Retry</p>' });
    expect(again.status).toBe(200);
    expect(again.body.data.waitingOn).toBe('SALES');
  });
});
