import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-151 / ADR 0030: a person removed from a group loses it completely. Their own rows for it are
// deleted with the removal; every read answers 404 or leaves the group out; the others keep the
// person's messages; adding them back makes them a new member.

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
import { removeFromGroup } from '../../src/modules/Conversation/conversation.access';
import { planChatPush } from '../../src/modules/Push/push.deliver';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `RM-${tag}-${name}`, fullName: `Rem ${name}`, email: `rm-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const api = '/api/v1/conversations';
const say = async (as: U, conversationId: string, body: string, extra: Record<string, unknown> = {}) => {
  const res = await request(app).post(`${api}/${conversationId}/messages`).set(auth(as.id)).send({ clientId: cid(), body, ...extra });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
};

const SECRET = `group-secret-${tag}`;
let owner: U, gone: U, other: U;
let groupId: string, otherGroupId: string;
let fromGone: string, ownerMsg: string, mention: string, hiddenMsg: string, otherGroupMsg: string, fileKey: string;

const mine = (userId: string, conversationId: string) => ({
  stars: prisma.messageStar.count({ where: { userId, message: { conversationId } } }),
  hidden: prisma.messageHidden.count({ where: { userId, message: { conversationId } } }),
  notes: prisma.notification.count({ where: { recipientId: userId, payload: { path: ['conversationId'], equals: conversationId } } }),
});

beforeAll(async () => {
  [owner, gone, other] = await Promise.all([mk('owner'), mk('gone'), mk('other')]);
  const create = async (name: string) =>
    (
      await prisma.conversation.create({
        data: { type: 'GROUP', name, createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: gone.id }, { userId: other.id }] } },
      })
    ).id;
  groupId = await create(`Rem group ${tag}`);
  otherGroupId = await create(`Rem other ${tag}`);

  fromGone = await say(gone, groupId, `written by the removed person ${tag}`);
  ownerMsg = await say(owner, groupId, `${SECRET} https://example.com`);
  mention = await say(owner, groupId, `hey you ${SECRET}`, { mentionIds: [gone.id] });
  hiddenMsg = await say(other, groupId, `to be hidden ${SECRET}`);
  otherGroupMsg = await say(owner, otherGroupId, `elsewhere ${tag}`, { mentionIds: [gone.id] });
  fileKey = `CHAT_ATTACHMENT/${owner.id}/${randomUUID()}-a.png`;
  await prisma.messageAttachment.create({ data: { messageId: BigInt(ownerMsg), fileKey, name: 'a.png', mimeType: 'image/png', sizeBytes: 10 } });

  // The person's own rows for the group: stars, "delete for me", a pin of the chat and a mute.
  for (const id of [ownerMsg, mention]) expect((await request(app).put(`/api/v1/messages/${id}/star`).set(auth(gone.id)).send({})).status).toBe(200);
  expect((await request(app).put(`/api/v1/messages/${otherGroupMsg}/star`).set(auth(gone.id)).send({})).status).toBe(200);
  expect((await request(app).post('/api/v1/messages/hide').set(auth(gone.id)).send({ messageIds: [hiddenMsg] })).status).toBe(200);
  expect((await request(app).put(`${api}/${groupId}/pin`).set(auth(gone.id)).send({})).status).toBe(200);
  expect((await request(app).put(`${api}/${groupId}/mute`).set(auth(gone.id)).send({ duration: 'always' })).status).toBe(200);
  // The others' rows for the same messages are not touched by the removal.
  expect((await request(app).put(`/api/v1/messages/${fromGone}/star`).set(auth(other.id)).send({})).status).toBe(200);
  await prisma.user.update({ where: { id: gone.id }, data: { pushAllGroupMessages: true } });
  await prisma.pushSubscription.create({ data: { userId: gone.id, endpoint: `https://push.test/${tag}`, p256dh: 'BKey', auth: 'Auth' } });
}, 60_000);

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `RM-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  const owned = (await prisma.conversation.findMany({ where: { createdById: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  await prisma.conversation.updateMany({ where: { id: { in: owned } }, data: { lastMessageId: null } });
  await prisma.message.updateMany({ where: { conversationId: { in: owned } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: owned } } });
  await prisma.conversation.deleteMany({ where: { id: { in: owned } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
}, 60_000);

describe('removing a member', () => {
  it('had the rows to delete before the removal', async () => {
    const before = mine(gone.id, groupId);
    expect(await before.stars).toBe(2);
    expect(await before.hidden).toBe(1);
    expect(await before.notes).toBe(1);
  });

  it('deletes their stars, hidden rows, notifications and pin for the group, and nothing else', async () => {
    state.events.length = 0;
    const res = await request(app).delete(`${api}/${groupId}/members/${gone.id}`).set(auth(owner.id));
    expect(res.status).toBe(200);

    const after = mine(gone.id, groupId);
    expect(await after.stars).toBe(0);
    expect(await after.hidden).toBe(0);
    expect(await after.notes).toBe(0);
    const row = await prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: groupId, userId: gone.id } } });
    expect(row.leftAt).not.toBeNull();
    expect(row).toMatchObject({ pinnedAt: null, mutedUntil: null, unreadCount: 0, lastReadMessageId: null });

    // Their rows for another group, and other people's rows for this one, stay.
    const elsewhere = mine(gone.id, otherGroupId);
    expect(await elsewhere.stars).toBe(1);
    expect(await elsewhere.notes).toBe(1);
    expect(await prisma.messageStar.count({ where: { userId: other.id, messageId: BigInt(fromGone) } })).toBe(1);

    // One last event tells their tabs to drop the group; the history line names nobody to them.
    const toGone = state.events.filter((e) => e.users.includes(gone.id));
    expect(toGone.map((e) => e.event)).toEqual([{ type: 'conversation', action: 'removed', conversationId: groupId }]);
  });

  it('keeps the messages they sent for the others', async () => {
    for (const who of [owner, other]) {
      const res = await request(app).get(`${api}/${groupId}/messages`).set(auth(who.id));
      expect(res.status).toBe(200);
      expect(res.body.data.messages.map((x: { id: string }) => x.id)).toContain(fromGone);
    }
    expect(await prisma.message.count({ where: { id: BigInt(fromGone), deletedAt: null } })).toBe(1);
  });
});

describe('every read by the removed person', () => {
  const c = (p = '') => `${api}/${groupId}${p}`;
  const reads: [string, () => string][] = [
    ['the group', () => c()],
    ['messages', () => c('/messages')],
    ['members to add', () => c('/addable')],
    ['pins', () => c('/pins')],
    ['presence', () => c('/presence')],
    ['shared items', () => c('/shared?kind=links')],
    ['stars of the chat', () => c('/stars')],
    ['search inside', () => `/api/v1/chat/search?q=${SECRET}&in=${groupId}`],
    ['link preview', () => `/api/v1/messages/${ownerMsg}/link-preview`],
    ['edit history', () => `/api/v1/messages/${ownerMsg}/edits`],
  ];

  it('answers 404 on the group’s own routes and leaks nothing', async () => {
    for (const [name, url] of reads) {
      const res = await request(app).get(url()).set(auth(gone.id));
      expect(res.status, `${name} answered ${res.status}`).toBe(404);
      expect(JSON.stringify(res.body), `${name} leaked`).not.toContain(SECRET);
    }
    expect((await request(app).put(`/api/v1/messages/${ownerMsg}/star`).set(auth(gone.id)).send({})).status).toBe(404);
  });

  it('refuses the group’s files, as for any non-member', async () => {
    const res = await request(app).get('/api/v1/files/download-url').query({ key: fileKey }).set(auth(gone.id));
    expect([403, 404]).toContain(res.status);
    expect(JSON.stringify(res.body)).not.toContain('s3.test');
  });

  it('leaves the group out of the list, unread badge, search, stars and notifications', async () => {
    const list = await request(app).get(api).set(auth(gone.id));
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([otherGroupId]);
    const unread = await request(app).get('/api/v1/chat/unread').set(auth(gone.id));
    expect(unread.body.data.conversations.map((x: { conversationId: string }) => x.conversationId)).not.toContain(groupId);
    const search = await request(app).get('/api/v1/chat/search').query({ q: SECRET }).set(auth(gone.id));
    expect(search.body.data.messages).toEqual([]);
    expect(JSON.stringify(search.body)).not.toContain(groupId);
    const stars = await request(app).get('/api/v1/chat/starred').set(auth(gone.id));
    expect(JSON.stringify(stars.body)).not.toContain(groupId);
    const notes = await request(app).get('/api/v1/notifications').set(auth(gone.id));
    expect(notes.status).toBe(200);
    expect(JSON.stringify(notes.body)).not.toContain(groupId);
  });

  it('gets no push and no event for new messages', async () => {
    state.events.length = 0;
    const id = await say(owner, groupId, `after the removal ${tag}`, { mentionAll: true });
    expect(state.events.some((e) => e.users.includes(gone.id))).toBe(false);
    expect((await planChatPush(BigInt(id))).map((p) => p.userId)).not.toContain(gone.id);
    expect(await prisma.notification.count({ where: { recipientId: gone.id, payload: { path: ['conversationId'], equals: groupId } } })).toBe(0);
  });
});

describe('added back later', () => {
  it('sees the group as a new member: full history, none of the old personal rows', async () => {
    expect((await request(app).post(`${api}/${groupId}/members`).set(auth(owner.id)).send({ userIds: [gone.id] })).status).toBe(200);
    const view = await request(app).get(`${api}/${groupId}`).set(auth(gone.id));
    expect(view.status).toBe(200);
    expect(view.body.data).toMatchObject({ myRole: 'MEMBER', pinnedAt: null, mutedUntil: null, lastReadMessageId: null });
    const ids = (await request(app).get(`${api}/${groupId}/messages?limit=50`).set(auth(gone.id))).body.data.messages.map((x: { id: string }) => x.id);
    // The message they had hidden for themselves is back, and their own old message is there.
    expect(ids).toEqual(expect.arrayContaining([fromGone, ownerMsg, hiddenMsg]));
    expect((await request(app).get(`${api}/${groupId}/stars`).set(auth(gone.id))).body.data.messageIds).toEqual([]);
  });
});

describe('a project group dropping someone', () => {
  it('uses the same clean-up (removeFromGroup) in the sync transaction', async () => {
    const project = await prisma.conversation.create({
      data: { type: 'PROJECT', name: `Rem project ${tag}`, createdById: owner.id, members: { create: [{ userId: owner.id }, { userId: other.id, pinnedAt: new Date() }] } },
    });
    const msg = await prisma.message.create({ data: { conversationId: project.id, senderId: owner.id, body: 'p', clientId: `rm-${tag}-p` } });
    await prisma.messageStar.create({ data: { userId: other.id, messageId: msg.id } });
    await prisma.messageHidden.create({ data: { userId: other.id, messageId: msg.id } });
    await prisma.notification.create({ data: { recipientId: other.id, type: 'CHAT_MENTION', payload: { conversationId: project.id, messageId: msg.id.toString() } } });
    expect(await prisma.$transaction((tx) => removeFromGroup(tx, project.id, [other.id]))).toBe(1);
    const after = mine(other.id, project.id);
    expect([await after.stars, await after.hidden, await after.notes]).toEqual([0, 0, 0]);
    const row = await prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: project.id, userId: other.id } } });
    expect(row.leftAt).not.toBeNull();
    expect(row.pinnedAt).toBeNull();
    expect((await request(app).get(`${api}/${project.id}`).set(auth(other.id))).status).toBe(404);
  });
});
