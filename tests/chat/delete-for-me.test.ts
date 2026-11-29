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
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `DM-${tag}-${name}`, fullName: `Dfm ${name}`, email: `dm-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

let owner: U, member: U, other: U, outsider: U;
let groupId: string;

const send = async (as: U, body: string) => {
  const res = await request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(as.id)).send({ clientId: cid(), body });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
};
const hide = (as: U, messageIds: string[]) => request(app).post('/api/v1/messages/hide').set(auth(as.id)).send({ messageIds });
const seen = async (as: U) => ((await request(app).get(`/api/v1/conversations/${groupId}/messages`).set(auth(as.id))).body.data.messages as { id: string }[]).map((m) => m.id);

beforeAll(async () => {
  [owner, member, other, outsider] = await Promise.all([mk('owner'), mk('member'), mk('other'), mk('outsider')]);
  groupId = (await prisma.conversation.create({ data: { type: 'GROUP', name: 'Dfm group', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }, { userId: other.id }] } } })).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `DM-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('Delete for me', () => {
  it('hides several messages for the caller only, and repeating it is a no-op', async () => {
    const a = await send(other, 'one');
    const b = await send(other, 'two');
    const keep = await send(other, 'three');
    expect((await hide(member, [a, b])).status).toBe(200);
    expect((await hide(member, [a])).status).toBe(200);
    expect(await seen(member)).toEqual([keep]);
    expect(await seen(owner)).toEqual([a, b, keep]);
    expect(await prisma.messageHidden.count({ where: { userId: member.id, messageId: { in: [BigInt(a), BigInt(b)] } } })).toBe(2);
    // The message itself is untouched for everyone.
    expect(await prisma.message.count({ where: { id: { in: [BigInt(a), BigInt(b)] }, deletedAt: null } })).toBe(2);
  });

  it('lets a member hide another person message for themselves, but not delete it for everyone', async () => {
    const id = await send(other, 'mine to keep');
    expect((await hide(member, [id])).status).toBe(200);
    expect((await request(app).delete(`/api/v1/messages/${id}`).set(auth(member.id))).status).toBe(403);
    expect((await request(app).delete(`/api/v1/messages/${id}`).set(auth(owner.id))).status).toBe(200);
  });

  it('gives a non-member 404 and hides nothing', async () => {
    const id = await send(owner, 'private');
    expect((await hide(outsider, [id])).status).toBe(404);
    expect(await prisma.messageHidden.count({ where: { userId: outsider.id } })).toBe(0);
    expect((await hide(member, [])).status).toBe(400);
  });
});
