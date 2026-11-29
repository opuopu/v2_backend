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
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

// Messages a reader hid ("Delete for me") also leave that reader's pins, starred messages and chat-list preview.
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `HE-${tag}-${name}`, fullName: `Hev ${name}`, email: `he-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

let owner: U, member: U;
let groupId: string;

const send = async (as: U, body: string) => {
  const res = await request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(as.id)).send({ clientId: cid(), body });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
};
const hide = (as: U, messageIds: string[]) => request(app).post('/api/v1/messages/hide').set(auth(as.id)).send({ messageIds });

beforeAll(async () => {
  [owner, member] = await Promise.all([mk('owner'), mk('member')]);
  groupId = (await prisma.conversation.create({ data: { type: 'GROUP', name: 'Hev group', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }] } } })).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `HE-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('hidden messages leave pins, stars and the preview', () => {
  it('drops a hidden pinned message from the reader’s pins only', async () => {
    const id = await send(owner, 'pinned one');
    expect((await request(app).put(`/api/v1/messages/${id}/pin`).set(auth(owner.id))).status).toBe(200);
    expect((await hide(member, [id])).status).toBe(200);
    const mine = await request(app).get(`/api/v1/conversations/${groupId}/pins`).set(auth(member.id));
    const theirs = await request(app).get(`/api/v1/conversations/${groupId}/pins`).set(auth(owner.id));
    expect(mine.body.data.map((m: { id: string }) => m.id)).not.toContain(id);
    expect(theirs.body.data.map((m: { id: string }) => m.id)).toContain(id);
  });

  it('drops a hidden starred message from the starred list and the chat’s star ids', async () => {
    const id = await send(owner, 'starred one');
    expect((await request(app).put(`/api/v1/messages/${id}/star`).set(auth(member.id))).status).toBe(200);
    expect((await hide(member, [id])).status).toBe(200);
    const list = await request(app).get('/api/v1/chat/starred').set(auth(member.id));
    expect(list.body.data.items.map((i: { message: { id: string } }) => i.message.id)).not.toContain(id);
    const ids = await request(app).get(`/api/v1/conversations/${groupId}/stars`).set(auth(member.id));
    expect(ids.body.data.messageIds).not.toContain(id);
  });

  it('shows the newest message the reader did not hide as the chat-list preview', async () => {
    const earlier = await send(owner, 'still visible');
    const last = await send(owner, 'hidden last');
    expect((await hide(member, [last])).status).toBe(200);
    const list = await request(app).get('/api/v1/conversations').set(auth(member.id));
    const mine = list.body.data.find((c: { id: string }) => c.id === groupId);
    expect(mine.lastMessage.id).toBe(earlier);
    const one = await request(app).get(`/api/v1/conversations/${groupId}`).set(auth(member.id));
    expect(one.body.data.lastMessage.id).toBe(earlier);
    const theirs = await request(app).get(`/api/v1/conversations/${groupId}`).set(auth(owner.id));
    expect(theirs.body.data.lastMessage.id).toBe(last);
  });
});
