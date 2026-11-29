import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MU-${tag}-${name}`, fullName: `Unread ${name}`, email: `mu-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, removed: U, sa: U;
let groupId: string;

const markUnread = (as: U | null, id = groupId) => {
  const r = request(app).post(`/api/v1/conversations/${id}/unread`);
  return (as ? r.set(auth(as.id)) : r).send({});
};
const unreadFor = async (as: U) => {
  const res = await request(app).get('/api/v1/conversations?limit=100').set(auth(as.id));
  return res.body.data.find((c: any) => c.id === groupId).unreadCount as number;
};
const read = (as: U) => request(app).post(`/api/v1/conversations/${groupId}/read`).set(auth(as.id)).send({});

beforeAll(async () => {
  [owner, member, outsider, removed, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('removed'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  groupId = (
    await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Unread', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }, { userId: removed.id }] } },
    })
  ).id;
  const sent = await request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(owner.id)).send({ clientId: cid(), body: 'hello' });
  expect(sent.status).toBe(201);
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `MU-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('mark as unread', () => {
  it('shows a read chat as unread again, only for the caller, and opening it clears it', async () => {
    expect((await read(owner)).status).toBe(200);
    expect(await unreadFor(owner)).toBe(0);
    const res = await markUnread(owner);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ conversationId: groupId, unreadCount: 1 });
    expect(await unreadFor(owner)).toBe(1);
    // Another member's count is untouched by it (the one new message from the owner is unread for them already).
    expect(await unreadFor(member)).toBe(1);
    expect((await read(owner)).status).toBe(200);
    expect(await unreadFor(owner)).toBe(0);
  });

  it('keeps a larger real count and does not move the read position', async () => {
    const before = await prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: groupId, userId: member.id } }, select: { lastReadMessageId: true, unreadCount: true } });
    const res = await markUnread(member);
    expect(res.body.data.unreadCount).toBe(Math.max(1, before.unreadCount));
    const after = await prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: groupId, userId: member.id } }, select: { lastReadMessageId: true } });
    expect(after.lastReadMessageId).toEqual(before.lastReadMessageId);
  });

  it('refuses a non-member, a removed member, the Super Admin and no login', async () => {
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: removed.id }, data: { leftAt: new Date() } });
    for (const who of [outsider, removed, sa]) expect((await markUnread(who)).status).toBe(404);
    expect((await markUnread(null)).status).toBe(401);
    expect((await markUnread(member, 'not-an-id')).status).toBe(404);
  });
});
