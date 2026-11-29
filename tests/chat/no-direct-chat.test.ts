import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-150 / ADR 0030: chat holds groups and project groups only. Old one-to-one chats stay in the
// database but answer 404 everywhere, leave every list and count, and get no events.

const state = vi.hoisted(() => ({ events: [] as { users: string[]; event: Record<string, unknown> }[] }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (users: string[], event: unknown) => {
    state.events.push({ users, event });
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
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => ({ size: 10, contentType: 'image/png' }),
  copyObject: async () => undefined,
  putObject: async () => undefined,
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { activeMemberIds } from '../../src/modules/Conversation/conversation.access';
import { planChatPush } from '../../src/modules/Push/push.deliver';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `ND-${tag}-${name}`, fullName: `Nodm ${name}`, email: `nd-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

const SECRET = `dm-secret-${tag}`;
let alice: U, bob: U;
let groupId: string, projectId: string, directId: string;
let directMsg: string, groupMsg: string, fileKey: string;

beforeAll(async () => {
  [alice, bob] = await Promise.all([mk('alice'), mk('bob')]);
  const both = [{ userId: alice.id, role: 'OWNER' as const }, { userId: bob.id }];
  groupId = (await prisma.conversation.create({ data: { type: 'GROUP', name: `Nodm group ${tag}`, createdById: alice.id, members: { create: both } } })).id;
  projectId = (await prisma.conversation.create({ data: { type: 'PROJECT', name: `Nodm project ${tag}`, createdById: alice.id, members: { create: [{ userId: alice.id }, { userId: bob.id }] } } })).id;
  directId = (
    await prisma.conversation.create({
      data: {
        type: 'DIRECT',
        directKey: `${tag}:dm`,
        createdById: alice.id,
        // Left over from before ADR 0030: unread, pinned and starred state on the old chat.
        members: { create: [{ userId: alice.id, unreadCount: 7, pinnedAt: new Date() }, { userId: bob.id, unreadCount: 3 }] },
      },
    })
  ).id;
  const d = await prisma.message.create({ data: { conversationId: directId, senderId: bob.id, body: `${SECRET} https://example.com`, clientId: `nd-${tag}-1` } });
  directMsg = d.id.toString();
  fileKey = `CHAT_ATTACHMENT/${bob.id}/${randomUUID()}-a.png`;
  await prisma.messageAttachment.create({ data: { messageId: d.id, fileKey, name: 'a.png', mimeType: 'image/png', sizeBytes: 10 } });
  await prisma.conversation.update({ where: { id: directId }, data: { lastMessageId: d.id, lastMessageAt: d.createdAt } });
  await prisma.messageStar.create({ data: { userId: alice.id, messageId: d.id } });
  const g = await prisma.message.create({ data: { conversationId: groupId, senderId: bob.id, body: `group words ${tag}`, clientId: `nd-${tag}-2` } });
  groupMsg = g.id.toString();
}, 60_000);

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `ND-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  const owned = (await prisma.conversation.findMany({ where: { createdById: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: owned } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: owned } } });
  await prisma.conversation.deleteMany({ where: { id: { in: owned } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
}, 60_000);

beforeEach(() => {
  state.events.length = 0;
});

describe('starting a one-to-one chat', () => {
  it('is refused with 403 and creates nothing', async () => {
    const before = await prisma.conversation.count({ where: { type: 'DIRECT' } });
    const res = await request(app).post('/api/v1/conversations/direct').set(auth(alice.id)).send({ userId: bob.id });
    expect(res.status).toBe(403);
    expect(await prisma.conversation.count({ where: { type: 'DIRECT' } })).toBe(before);
    expect(state.events).toEqual([]);
  });
});

type Route = { name: string; method: 'get' | 'post' | 'put' | 'patch' | 'delete'; url: () => string; body?: () => object };
const c = (p = '') => `/api/v1/conversations/${directId}${p}`;
const m = (p = '') => `/api/v1/messages/${directMsg}${p}`;
const routes: Route[] = [
  { name: 'read', method: 'get', url: () => c() },
  { name: 'messages', method: 'get', url: () => c('/messages') },
  { name: 'send', method: 'post', url: () => c('/messages'), body: () => ({ clientId: cid(), body: 'hello' }) },
  { name: 'mark read', method: 'post', url: () => c('/read'), body: () => ({}) },
  { name: 'mark unread', method: 'post', url: () => c('/unread'), body: () => ({}) },
  { name: 'typing', method: 'post', url: () => c('/typing'), body: () => ({}) },
  { name: 'presence', method: 'get', url: () => c('/presence') },
  { name: 'pins', method: 'get', url: () => c('/pins') },
  { name: 'shared', method: 'get', url: () => c('/shared?kind=media') },
  { name: 'stars of the chat', method: 'get', url: () => c('/stars') },
  { name: 'mute', method: 'put', url: () => c('/mute'), body: () => ({ duration: 'always' }) },
  { name: 'pin chat', method: 'put', url: () => c('/pin'), body: () => ({}) },
  { name: 'hide chat', method: 'put', url: () => c('/hide'), body: () => ({ hidden: true }) },
  { name: 'react', method: 'put', url: () => m('/reactions'), body: () => ({ emoji: 'heart' }) },
  { name: 'unreact', method: 'delete', url: () => m('/reactions?emoji=heart') },
  { name: 'star', method: 'put', url: () => m('/star'), body: () => ({}) },
  { name: 'unstar', method: 'delete', url: () => m('/star') },
  { name: 'edit', method: 'patch', url: () => m(), body: () => ({ body: 'changed' }) },
  { name: 'delete', method: 'delete', url: () => m() },
  { name: 'edit history', method: 'get', url: () => m('/edits') },
  { name: 'link preview', method: 'get', url: () => m('/link-preview') },
  { name: 'forward from it', method: 'post', url: () => m('/forward'), body: () => ({ clientId: cid(), conversationIds: [groupId] }) },
  { name: 'delete for me', method: 'post', url: () => '/api/v1/messages/hide', body: () => ({ messageIds: [directMsg] }) },
  { name: 'forward to it', method: 'post', url: () => `/api/v1/messages/${groupMsg}/forward`, body: () => ({ clientId: cid(), conversationIds: [directId] }) },
  { name: 'search inside', method: 'get', url: () => `/api/v1/chat/search?q=${SECRET}&in=${directId}` },
  { name: 'download its file', method: 'get', url: () => `/api/v1/files/download-url?key=${encodeURIComponent(fileKey)}` },
];

describe('an existing one-to-one chat is gone for both people', () => {
  for (const who of ['alice', 'bob'] as const) {
    it(`answers 404 to ${who} on every route, leaks nothing and sends no event`, async () => {
      const u = who === 'alice' ? alice : bob;
      for (const r of routes) {
        const req = request(app)[r.method](r.url()).set(auth(u.id));
        const res = await (r.body ? req.send(r.body()) : req);
        expect(res.status, `${r.name} answered ${res.status}`).toBe(404);
        expect(JSON.stringify(res.body), `${r.name} leaked text`).not.toContain(SECRET);
      }
      expect(state.events).toEqual([]);
    });
  }

  it('changed nothing in the old chat and deleted nothing', async () => {
    expect(await prisma.message.count({ where: { conversationId: directId } })).toBe(1);
    expect(await prisma.message.count({ where: { conversationId: groupId } })).toBe(1);
    const msg = await prisma.message.findUniqueOrThrow({ where: { id: BigInt(directMsg) } });
    expect(msg).toMatchObject({ deletedAt: null, editedAt: null });
    expect(await prisma.messageReaction.count({ where: { messageId: BigInt(directMsg) } })).toBe(0);
    expect(await prisma.messageHidden.count({ where: { messageId: BigInt(directMsg) } })).toBe(0);
    expect(await prisma.messageStar.count({ where: { messageId: BigInt(directMsg) } })).toBe(1);
  });

  it('has nobody to send events or pushes to', async () => {
    expect(await activeMemberIds(directId)).toEqual([]);
    expect((await activeMemberIds(groupId)).sort()).toEqual([alice.id, bob.id].sort());
    await prisma.user.update({ where: { id: alice.id }, data: { pushAllGroupMessages: true } });
    await prisma.pushSubscription.create({ data: { userId: alice.id, endpoint: `https://push.test/${tag}`, p256dh: 'BKey', auth: 'Auth' } });
    expect(await planChatPush(BigInt(directMsg))).toEqual([]);
    expect((await planChatPush(BigInt(groupMsg))).map((p) => p.userId)).toEqual([alice.id]);
  });
});

describe('it leaves every list and count', () => {
  it('is not in the chat list, active or archived', async () => {
    for (const archived of ['false', 'true']) {
      const res = await request(app).get(`/api/v1/conversations?archived=${archived}`).set(auth(alice.id));
      expect(res.status).toBe(200);
      expect(res.body.data.map((x: { id: string }) => x.id)).not.toContain(directId);
    }
    const list = await request(app).get('/api/v1/conversations').set(auth(alice.id));
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([groupId, projectId]));
    expect(list.body.meta.total).toBe(2);
  });

  it('is not in the unread badge', async () => {
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: alice.id }, data: { unreadCount: 2 } });
    const res = await request(app).get('/api/v1/chat/unread').set(auth(alice.id));
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.conversations).toEqual([{ conversationId: groupId, unreadCount: 2 }]);
  });

  it('is not in search', async () => {
    const res = await request(app).get('/api/v1/chat/search').query({ q: SECRET }).set(auth(alice.id));
    expect(res.status).toBe(200);
    expect(res.body.data.messages).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain(directId);
    const groups = await request(app).get('/api/v1/chat/search').query({ q: `group words ${tag}`, type: 'messages' }).set(auth(alice.id));
    expect(groups.body.data.messages.map((x: { messageId: string }) => x.messageId)).toEqual([groupMsg]);
  });

  it('is not in the starred list', async () => {
    const res = await request(app).get('/api/v1/chat/starred').set(auth(alice.id));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('does not use up a chat pin', async () => {
    // Alice still has the old chat pinned in the database; three groups can be pinned anyway.
    const extra = await Promise.all(
      [1, 2].map(async (i) => (await prisma.conversation.create({ data: { type: 'GROUP', name: `Pin ${i} ${tag}`, createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }] } } })).id),
    );
    for (const id of [groupId, ...extra]) {
      expect((await request(app).put(`/api/v1/conversations/${id}/pin`).set(auth(alice.id)).send({})).status).toBe(200);
    }
    for (const id of [groupId, ...extra]) await request(app).delete(`/api/v1/conversations/${id}/pin`).set(auth(alice.id));
  });
});

describe('groups and project groups are unaffected', () => {
  it('reads, sends, reacts and forwards in a group and a project group', async () => {
    for (const id of [groupId, projectId]) {
      expect((await request(app).get(`/api/v1/conversations/${id}/messages`).set(auth(alice.id))).status).toBe(200);
      const sent = await request(app).post(`/api/v1/conversations/${id}/messages`).set(auth(alice.id)).send({ clientId: cid(), body: `still works ${tag}` });
      expect(sent.status).toBe(201);
      expect((await request(app).put(`/api/v1/messages/${sent.body.data.id}/reactions`).set(auth(bob.id)).send({ emoji: 'heart' })).status).toBe(200);
    }
    expect(state.events.some((e) => e.event.type === 'message' && e.event.conversationId === groupId)).toBe(true);
    const fwd = await request(app).post(`/api/v1/messages/${groupMsg}/forward`).set(auth(alice.id)).send({ clientId: cid(), conversationIds: [projectId] });
    expect(fwd.status).toBe(200);
    expect(fwd.body.data.results).toEqual([expect.objectContaining({ conversationId: projectId, ok: true })]);
  });
});
