import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async () => undefined,
  broadcastStrict: async () => undefined,
  onlineUsers: async () => [],
  disconnect: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => ({ size: 10, contentType: 'image/png' }),
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `C80-${tag}-${name}`, fullName: `Sec ${name}`, email: `c80-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, superAdmin: U, removed: U, blocked: U;
let groupId: string, messageId: string, pinnedId: string;
const SECRET = `top-secret-${tag}`;

beforeAll(async () => {
  [owner, member, outsider, superAdmin, removed, blocked] = await Promise.all([
    mk('owner'),
    mk('member'),
    mk('outsider'),
    mk('sa', { systemRole: 'SUPER_ADMIN' }),
    mk('removed'),
    mk('blocked', { accountStatus: 'BLOCKED' }),
  ]);
  groupId = (
    await prisma.conversation.create({
      data: {
        type: 'GROUP',
        name: `Secret group ${tag}`,
        createdById: owner.id,
        members: {
          create: [
            { userId: owner.id, role: 'OWNER' },
            { userId: member.id },
            { userId: removed.id, leftAt: new Date() },
            { userId: blocked.id },
          ],
        },
      },
    })
  ).id;
  const m = await prisma.message.create({ data: { conversationId: groupId, senderId: owner.id, body: SECRET, clientId: `sec-${tag}-1` } });
  messageId = m.id.toString();
  const p = await prisma.message.create({ data: { conversationId: groupId, senderId: owner.id, body: `pinned ${SECRET}`, clientId: `sec-${tag}-2` } });
  pinnedId = p.id.toString();
  await prisma.messagePin.create({ data: { conversationId: groupId, messageId: p.id, pinnedById: owner.id } });
}, 60_000);

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C80-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
}, 60_000);

type Route = { name: string; method: 'get' | 'post' | 'put' | 'patch' | 'delete'; url: () => string; body?: () => object };
const routes: Route[] = [
  { name: 'read conversation', method: 'get', url: () => `/api/v1/conversations/${groupId}` },
  { name: 'rename', method: 'patch', url: () => `/api/v1/conversations/${groupId}`, body: () => ({ name: 'hijacked' }) },
  { name: 'add member', method: 'post', url: () => `/api/v1/conversations/${groupId}/members`, body: () => ({ userIds: [outsider.id] }) },
  { name: 'remove member', method: 'delete', url: () => `/api/v1/conversations/${groupId}/members/${member.id}` },
  { name: 'promote', method: 'patch', url: () => `/api/v1/conversations/${groupId}/members/${member.id}`, body: () => ({ role: 'ADMIN' }) },
  { name: 'leave', method: 'post', url: () => `/api/v1/conversations/${groupId}/leave` },
  { name: 'mute', method: 'put', url: () => `/api/v1/conversations/${groupId}/mute`, body: () => ({ duration: 'always' }) },
  { name: 'list messages', method: 'get', url: () => `/api/v1/conversations/${groupId}/messages` },
  { name: 'messages around', method: 'get', url: () => `/api/v1/conversations/${groupId}/messages?around=${messageId}` },
  { name: 'messages after', method: 'get', url: () => `/api/v1/conversations/${groupId}/messages?after=0` },
  { name: 'messages changed', method: 'get', url: () => `/api/v1/conversations/${groupId}/messages?changedSince=2020-01-01T00:00:00Z` },
  { name: 'send', method: 'post', url: () => `/api/v1/conversations/${groupId}/messages`, body: () => ({ clientId: `intrude-${randomUUID().slice(0, 12)}`, body: 'let me in' }) },
  { name: 'mark read', method: 'post', url: () => `/api/v1/conversations/${groupId}/read`, body: () => ({}) },
  { name: 'typing', method: 'post', url: () => `/api/v1/conversations/${groupId}/typing`, body: () => ({}) },
  { name: 'presence', method: 'get', url: () => `/api/v1/conversations/${groupId}/presence` },
  { name: 'pins', method: 'get', url: () => `/api/v1/conversations/${groupId}/pins` },
  { name: 'link preview', method: 'get', url: () => `/api/v1/messages/${messageId}/link-preview` },
  { name: 'star', method: 'put', url: () => `/api/v1/messages/${messageId}/star`, body: () => ({}) },
  { name: 'unstar', method: 'delete', url: () => `/api/v1/messages/${messageId}/star` },
  { name: 'stars of a chat', method: 'get', url: () => `/api/v1/conversations/${groupId}/stars` },
  { name: 'pin chat', method: 'put', url: () => `/api/v1/conversations/${groupId}/pin`, body: () => ({}) },
  { name: 'unpin chat', method: 'delete', url: () => `/api/v1/conversations/${groupId}/pin` },
  { name: 'mark unread', method: 'post', url: () => `/api/v1/conversations/${groupId}/unread`, body: () => ({}) },
  { name: 'shared items', method: 'get', url: () => `/api/v1/conversations/${groupId}/shared?kind=links` },
  { name: 'edit history', method: 'get', url: () => `/api/v1/messages/${messageId}/edits` },
  { name: 'forward', method: 'post', url: () => `/api/v1/messages/${messageId}/forward`, body: () => ({ clientId: 'fwdcheck-0001', conversationIds: [groupId] }) },
  { name: 'edit message', method: 'patch', url: () => `/api/v1/messages/${messageId}`, body: () => ({ body: 'rewritten' }) },
  { name: 'delete message', method: 'delete', url: () => `/api/v1/messages/${messageId}` },
  { name: 'react', method: 'put', url: () => `/api/v1/messages/${messageId}/reactions`, body: () => ({ emoji: 'heart' }) },
  { name: 'unreact', method: 'delete', url: () => `/api/v1/messages/${messageId}/reactions?emoji=heart` },
  { name: 'pin', method: 'put', url: () => `/api/v1/messages/${messageId}/pin` },
  { name: 'unpin', method: 'delete', url: () => `/api/v1/messages/${pinnedId}/pin` },
  { name: 'search inside', method: 'get', url: () => `/api/v1/chat/search?q=${SECRET}&in=${groupId}` },
];

describe('nobody outside the group gets in, on any route', () => {
  const personas: [string, () => Record<string, string>][] = [
    ['an outsider', () => auth(outsider.id)],
    ['a Super Admin', () => auth(superAdmin.id)],
    ['a removed member', () => auth(removed.id)],
    ['a blocked member', () => auth(blocked.id)],
    ['nobody logged in', () => ({})],
  ];

  for (const [who, headers] of personas) {
    it(`refuses ${who} on every route and leaks nothing`, async () => {
      for (const r of routes) {
        const req = request(app)[r.method](r.url()).set(headers());
        const res = await (r.body ? req.send(r.body()) : req);
        expect([401, 403, 404], `${who} → ${r.name} answered ${res.status}`).toContain(res.status);
        expect(JSON.stringify(res.body), `${r.name} leaked text`).not.toContain(SECRET);
      }
    });
  }

  it('changed nothing', async () => {
    const group = await prisma.conversation.findUniqueOrThrow({ where: { id: groupId }, include: { members: true } });
    expect(group.name).toBe(`Secret group ${tag}`);
    expect(group.members.filter((m) => m.leftAt === null)).toHaveLength(3);
    expect(group.members.find((m) => m.userId === member.id)?.role).toBe('MEMBER');
    const msg = await prisma.message.findUniqueOrThrow({ where: { id: BigInt(messageId) } });
    expect(msg).toMatchObject({ body: SECRET, deletedAt: null, editedAt: null });
    expect(await prisma.messageReaction.count({ where: { messageId: BigInt(messageId) } })).toBe(0);
    expect(await prisma.messagePin.count({ where: { conversationId: groupId } })).toBe(1);
    expect(await prisma.message.count({ where: { conversationId: groupId } })).toBe(2);
  });

  it('lets a real member through, so the refusals above mean something', async () => {
    const res = await request(app).get(`/api/v1/conversations/${groupId}/messages`).set(auth(member.id));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(SECRET);
  });
});

describe('what a member cannot do', () => {
  it("cannot edit, delete or pin another member's message, or manage the group", async () => {
    expect((await request(app).patch(`/api/v1/messages/${messageId}`).set(auth(member.id)).send({ body: 'x' })).status).toBe(403);
    expect((await request(app).delete(`/api/v1/messages/${messageId}`).set(auth(member.id))).status).toBe(403);
    expect((await request(app).put(`/api/v1/messages/${messageId}/pin`).set(auth(member.id))).status).toBe(403);
    expect((await request(app).patch(`/api/v1/conversations/${groupId}`).set(auth(member.id)).send({ name: 'x' })).status).toBe(403);
    expect((await request(app).post(`/api/v1/conversations/${groupId}/members`).set(auth(member.id)).send({ userIds: [outsider.id] })).status).toBe(403);
  });

  it('ignores fields it is not allowed to set', async () => {
    const other = randomUUID();
    const res = await request(app)
      .patch(`/api/v1/conversations/${groupId}`)
      .set(auth(owner.id))
      .send({ name: 'Renamed', type: 'DIRECT', createdById: outsider.id, projectId: other, directKey: 'x', isArchived: false });
    expect(res.status).toBe(200);
    const row = await prisma.conversation.findUniqueOrThrow({ where: { id: groupId } });
    expect(row).toMatchObject({ name: 'Renamed', type: 'GROUP', createdById: owner.id, projectId: null, directKey: null });
    await prisma.conversation.update({ where: { id: groupId }, data: { name: `Secret group ${tag}` } });
  });

  it('sends as the logged-in person whatever the body says', async () => {
    const res = await request(app)
      .post(`/api/v1/conversations/${groupId}/messages`)
      .set(auth(member.id))
      .send({ clientId: `spoof-${tag}-1`, body: 'honest', senderId: owner.id, conversationId: randomUUID(), type: 'SYSTEM', deletedAt: new Date(), createdAt: '2001-01-01T00:00:00Z' });
    expect(res.status).toBe(201);
    const row = await prisma.message.findUniqueOrThrow({ where: { id: BigInt(res.body.data.id) } });
    expect(row).toMatchObject({ senderId: member.id, conversationId: groupId, type: 'TEXT', deletedAt: null });
    expect(row.createdAt.getFullYear()).toBeGreaterThan(2020);
  });

  it('cannot attach someone else\'s upload or a file of another kind', async () => {
    const theirs = `CHAT_ATTACHMENT/${owner.id}/${randomUUID()}-a.png`;
    const asAvatar = `AVATAR/${member.id}/${randomUUID()}-a.png`;
    for (const key of [theirs, asAvatar, 'CHAT_ATTACHMENT/../x', `CHAT_ATTACHMENT/${member.id}/../../${owner.id}/${randomUUID()}-a.png`]) {
      const res = await request(app)
        .post(`/api/v1/conversations/${groupId}/messages`)
        .set(auth(member.id))
        .send({ clientId: `att-${randomUUID().slice(0, 12)}`, attachments: [{ key, name: 'a.png', mimeType: 'image/png', size: 10 }] });
      expect(res.status, key).toBe(400);
    }
  });
});

describe('ids and text that look like attacks', () => {
  it('answers a bad id with 404, never 500', async () => {
    for (const id of ['abc', '1;DROP TABLE messages', '99999999999999999999', '-1', '0x10', '1e5', ' ']) {
      const a = await request(app).patch(`/api/v1/messages/${encodeURIComponent(id)}`).set(auth(member.id)).send({ body: 'x' });
      expect(a.status, `message id ${id}`).toBeLessThan(500);
      const b = await request(app).get(`/api/v1/conversations/${encodeURIComponent(id)}/messages`).set(auth(member.id));
      expect(b.status, `conversation id ${id}`).toBe(404);
    }
    expect((await request(app).get(`/api/v1/conversations/${groupId}/messages?before=1;DROP`).set(auth(member.id))).status).toBe(400);
  });

  it('treats search text as text: wildcards and SQL do nothing special', async () => {
    await prisma.message.createMany({
      data: [
        { conversationId: groupId, senderId: owner.id, body: `plain talk ${tag} no symbols`, clientId: `inj-${tag}-1` },
        { conversationId: groupId, senderId: owner.id, body: `plain talk ${tag} 100%% done`, clientId: `inj-${tag}-2` },
      ],
    });
    const search = async (q: string) => request(app).get('/api/v1/chat/search').query({ q, type: 'messages', in: groupId }).set(auth(owner.id));
    const hits = async (q: string) => (await search(q)).body.data.messages.map((m: { snippet: { text: string }[] }) => m.snippet.map((p) => p.text).join(''));

    const pct = await hits('%%');
    expect(pct.length).toBe(1);
    expect(pct[0]).toContain('100%% done');
    expect(await hits('t_lk')).toEqual([]); // _ is not "any one letter"
    expect(await hits('\\\\')).toEqual([]); // two backslashes
    for (const q of [`' OR 1=1 --`, `"; DROP TABLE messages; --`, `a' UNION SELECT body FROM messages --`, 'x:* | y & !z']) {
      const res = await search(q);
      expect(res.status, q).toBe(200);
      expect(res.body.data.messages).toEqual([]);
    }
    expect(await prisma.message.count({ where: { conversationId: groupId } })).toBeGreaterThanOrEqual(4); // nothing dropped
  });

  it('returns markup in a message as plain text, never added tags', async () => {
    const body = '<img src=x onerror=alert(1)> <script>alert(2)</script>';
    const sent = await request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(member.id)).send({ clientId: `xss-${tag}-1`, body });
    expect(sent.body.data.body).toBe(body);
    const found = await request(app).get('/api/v1/chat/search').query({ q: 'alert', type: 'messages', in: groupId }).set(auth(owner.id));
    const snippet = JSON.stringify(found.body.data.messages[0]?.snippet ?? []);
    expect(snippet).not.toContain('<mark>');
    expect(found.body.data.messages[0].snippet.every((p: { text: string; match: boolean }) => typeof p.text === 'string' && typeof p.match === 'boolean')).toBe(true);
  });
});

describe('file links', () => {
  const link = (as: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));

  it('refuses keys that point outside a chat file', async () => {
    for (const key of ['CHAT_ATTACHMENT/../../etc/passwd', `CHAT_ATTACHMENT/${member.id}`, `CHAT_ATTACHMENT/${member.id}/`, `NOPE/${member.id}/x`, '', `CHAT_ATTACHMENT/not-a-uuid/${randomUUID()}-a.png`]) {
      const res = await link(member, key);
      expect([400, 403, 404], key).toContain(res.status);
    }
  });

  it('opens a sent file for members only, never for a Super Admin or after removal or deletion', async () => {
    const key = `CHAT_ATTACHMENT/${owner.id}/${randomUUID()}-doc.png`;
    const sent = await request(app)
      .post(`/api/v1/conversations/${groupId}/messages`)
      .set(auth(owner.id))
      .send({ clientId: `file-${tag}-1`, attachments: [{ key, name: 'doc.png', mimeType: 'image/png', size: 10 }] });
    expect(sent.status).toBe(201);
    expect((await link(member, key)).status).toBe(200);
    for (const who of [outsider, superAdmin, removed]) expect((await link(who, key)).status, who.id).toBe(403);
    await request(app).delete(`/api/v1/messages/${sent.body.data.id}`).set(auth(owner.id));
    expect((await link(member, key)).status).toBe(403);
  });
});

// The realtime server config lives next to this repo (../centrifugo); CI checks out the backend alone.
describe.skipIf(!fs.existsSync(path.join(process.cwd(), '..', 'centrifugo')))('the realtime server settings', () => {
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), '..', 'centrifugo', file), 'utf8')) as {
    client?: Record<string, unknown>;
    channel?: { namespaces?: Record<string, unknown>[]; without_namespace?: Record<string, unknown> };
  };

  for (const file of ['config.dev.json', 'config.prod.json']) {
    it(`${file}: browsers cannot subscribe, publish, read presence or history on their own`, () => {
      const cfg = read(file);
      const ns = cfg.channel?.namespaces?.find((n) => n.name === 'personal');
      expect(ns).toBeTruthy();
      const risky = ['allow_subscribe_for_client', 'allow_publish_for_client', 'allow_presence_for_client', 'allow_history_for_client', 'allow_user_limited_channels'];
      for (const key of risky) {
        expect(ns![key], `${file} personal.${key}`).not.toBe(true);
        expect(cfg.channel?.without_namespace?.[key], `${file} without_namespace.${key}`).not.toBe(true);
        expect(cfg.client?.[key], `${file} client.${key}`).not.toBe(true);
      }
      expect(cfg.client?.allow_anonymous_connect_without_token).not.toBe(true);
      expect(ns!.presence).toBe(true); // the server uses presence to show who is online; browsers cannot read it
    });
  }
});

describe('rate limits', () => {
  it('stops a runaway search, presence poll and reaction storm', async () => {
    const a = await mk('rl-a');
    const g = await prisma.conversation.create({ data: { type: 'GROUP', name: 'rl', createdById: a.id, members: { create: [{ userId: a.id, role: 'OWNER' }] } } });
    const m = await prisma.message.create({ data: { conversationId: g.id, senderId: a.id, body: 'rate me', clientId: `rl-${tag}-1` } });

    const searches: number[] = [];
    for (let i = 0; i < 62; i++) searches.push((await request(app).get('/api/v1/chat/search').query({ q: 'rate', type: 'messages' }).set(auth(a.id))).status);
    expect(searches.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(searches[60]).toBe(429);

    const polls: number[] = [];
    for (let i = 0; i < 32; i++) polls.push((await request(app).get(`/api/v1/conversations/${g.id}/presence`).set(auth(a.id))).status);
    expect(polls[29]).toBe(200);
    expect(polls[30]).toBe(429);

    const reacts: number[] = [];
    for (let i = 0; i < 122; i++) reacts.push((await request(app).put(`/api/v1/messages/${m.id}/reactions`).set(auth(a.id)).send({ emoji: 'heart' })).status);
    expect(reacts[119]).toBe(200);
    expect(reacts[120]).toBe(429);
    expect(JSON.stringify((await request(app).put(`/api/v1/messages/${m.id}/reactions`).set(auth(a.id)).send({ emoji: 'heart' })).body)).toContain('too fast');
  }, 60_000);
});
