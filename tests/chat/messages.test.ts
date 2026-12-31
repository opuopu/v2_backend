import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sent: [] as { users: string[]; event: any }[],
  failPublish: false,
  queued: [] as { name: string; data: any }[],
}));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async () => undefined,
  broadcastStrict: async (users: string[], event: unknown) => {
    if (state.failPublish) throw new Error('Centrifugo is down');
    state.sent.push({ users, event });
  },
  disconnect: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (name: string, data: unknown) => {
    state.queued.push({ name, data });
  },
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import globalErrorHandler from '../../src/middlewares/globalErrorhandler';
import { Prisma } from '../../generated/prisma/client';
import { chatCleanup } from '../../src/modules/Message/message.job';

const tag = randomUUID().slice(0, 8);
const conv = '/api/v1/conversations';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);

type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `C68-${tag}-${name}`,
      fullName: `Msg ${name}`,
      email: `c68-${tag}-${name}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });

let alice: U, bob: U, carol: U, outsider: U, superAdmin: U, blocked: U, spammer: U;
let groupId: string;

const send = (as: U, body = 'hello', clientId = cid(), id = groupId) =>
  request(app).post(`${conv}/${id}/messages`).set(auth(as.id)).send({ clientId, body });

beforeAll(async () => {
  [alice, bob, carol, outsider, superAdmin, blocked, spammer] = await Promise.all([
    mk('alice'),
    mk('bob'),
    mk('carol'),
    mk('outsider'),
    mk('super', { systemRole: 'SUPER_ADMIN' }),
    mk('blocked', { accountStatus: 'BLOCKED' }),
    mk('spammer'),
  ]);
  const g = await prisma.conversation.create({
    data: {
      type: 'GROUP',
      name: 'Msg group',
      createdById: alice.id,
      members: {
        create: [
          { userId: alice.id, role: 'OWNER' },
          { userId: bob.id },
          { userId: carol.id },
          { userId: blocked.id },
          { userId: spammer.id },
        ],
      },
    },
  });
  groupId = g.id;
});

beforeEach(() => {
  state.sent.length = 0;
  state.queued.length = 0;
  state.failPublish = false;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C68-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.messageEdit.deleteMany({ where: { message: { senderId: { in: ids } } } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('send', () => {
  it('saves, updates the conversation and publishes to active members only', async () => {
    const res = await send(alice, 'first');
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ body: 'first', conversationId: groupId, deleted: false });
    expect(res.body.data.sender).toMatchObject({ id: alice.id });
    const c = await prisma.conversation.findUniqueOrThrow({ where: { id: groupId } });
    expect(c.lastMessageId?.toString()).toBe(res.body.data.id);
    const pub = state.sent.find((s) => s.event.type === 'message')!;
    expect(pub.users.sort()).toEqual([alice.id, bob.id, carol.id, spammer.id].sort());
    expect(pub.users).not.toContain(blocked.id);
    expect(pub.event.message.id).toBe(res.body.data.id);
  });

  it('returns the same message for a retried clientId and publishes once', async () => {
    const clientId = cid();
    const a = await send(bob, 'once', clientId);
    state.sent.length = 0;
    const b = await send(bob, 'once', clientId);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(state.sent).toHaveLength(0);
    const [x, y, z] = await Promise.all([send(bob, 'race', 'race-' + tag), send(bob, 'race', 'race-' + tag), send(bob, 'race', 'race-' + tag)]);
    expect(new Set([x.body.data.id, y.body.data.id, z.body.data.id]).size).toBe(1);
    expect(await prisma.message.count({ where: { senderId: bob.id, clientId: 'race-' + tag } })).toBe(1);
  });

  it('maps overload errors to 503 with Retry-After and no SQL, leaves other errors alone', () => {
    const run = (err: unknown) => {
      const out: { code?: number; headers: Record<string, string>; body?: any } = { headers: {} };
      const res: any = {
        status: (c: number) => ((out.code = c), res),
        set: (k: string, v: string) => ((out.headers[k] = v), res),
        json: (b: unknown) => ((out.body = b), res),
      };
      globalErrorHandler(err, {} as never, res, () => undefined);
      return out;
    };
    for (const code of ['P2024', 'P2028', 'P1001', 'P1002', 'P1008', 'P1017']) {
      const r = run(new Prisma.PrismaClientKnownRequestError('SELECT secret FROM x timed out', { code, clientVersion: 'test' }));
      expect(r.code).toBe(503);
      expect(r.headers['Retry-After']).toBe('2');
      expect(r.body.message).toBe('The server is busy. Please try again.');
      expect(JSON.stringify(r.body)).not.toMatch(/SELECT|secret/);
    }
    expect(run(new Error('timeout exceeded when trying to connect')).code).toBe(503);
    expect(run(new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: 'test' })).code).toBe(409);
    expect(run(new Prisma.PrismaClientKnownRequestError('x', { code: 'P2010', clientVersion: 'test' })).code).toBe(400);
  });

  it('refuses non-members, Super Admin, blocked users and a removed member', async () => {
    expect((await send(outsider)).status).toBe(404);
    expect((await send(superAdmin)).status).toBe(404);
    expect((await send(blocked)).status).toBe(401);
    expect((await request(app).get(`${conv}/${groupId}/messages`).set(auth(superAdmin.id))).status).toBe(404);
    const temp = await mk('temp');
    await prisma.conversationMember.create({ data: { conversationId: groupId, userId: temp.id, leftAt: new Date() } });
    expect((await send(temp)).status).toBe(404);
    expect((await request(app).get(`${conv}/${groupId}/messages`).set(auth(temp.id))).status).toBe(404);
  });

  it('validates the body', async () => {
    expect((await send(alice, '   ')).status).toBe(400);
    expect((await send(alice, 'x'.repeat(4001))).status).toBe(400);
    expect((await send(alice, 'x'.repeat(4000))).status).toBe(201);
    expect((await send(alice, 'hi', 'short')).status).toBe(400);
  });

  it('still saves when the realtime push fails, and queues a retry', async () => {
    state.failPublish = true;
    const res = await send(carol, 'while down');
    expect(res.status).toBe(201);
    expect(await prisma.message.count({ where: { id: BigInt(res.body.data.id) } })).toBe(1);
    expect(state.queued).toHaveLength(1);
    expect(state.queued[0].name).toBe('chatPublishRetry');
    expect(state.queued[0].data.event.message.id).toBe(res.body.data.id);
  });

  it('limits a user to 30 messages a minute', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) codes.push((await send(spammer, `m${i}`)).status);
    expect(codes.slice(0, 30).every((c) => c === 201)).toBe(true);
    expect(codes[30]).toBe(429);
  });
});

describe('unread and read', () => {
  it('raises unread for others, clears it on read, and skips muted groups in the total', async () => {
    const g = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Unread', createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }, { userId: bob.id }, { userId: carol.id }] } },
    });
    await send(alice, 'one', cid(), g.id);
    await send(alice, 'two', cid(), g.id);
    const bobMember = () => prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: g.id, userId: bob.id } } });
    expect((await bobMember()).unreadCount).toBe(2);
    const aliceMember = await prisma.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: g.id, userId: alice.id } } });
    expect(aliceMember.unreadCount).toBe(0);

    const total = await request(app).get('/api/v1/chat/unread').set(auth(bob.id));
    expect(total.body.data.total).toBeGreaterThanOrEqual(2);
    expect(total.body.data.conversations.find((c: { conversationId: string }) => c.conversationId === g.id).unreadCount).toBe(2);

    // Muted conversations leave the badge.
    await request(app).put(`${conv}/${g.id}/mute`).set(auth(bob.id)).send({ duration: 'always' });
    const muted = await request(app).get('/api/v1/chat/unread').set(auth(bob.id));
    expect(muted.body.data.conversations.some((c: { conversationId: string }) => c.conversationId === g.id)).toBe(false);

    const read = await request(app).post(`${conv}/${g.id}/read`).set(auth(bob.id)).send({});
    expect(read.body.data.unreadCount).toBe(0);
    expect((await bobMember()).unreadCount).toBe(0);
    expect(state.sent.some((s) => s.event.type === 'read' && s.event.userId === bob.id)).toBe(true);
    expect((await request(app).post(`${conv}/${g.id}/read`).set(auth(outsider.id)).send({})).status).toBe(404);
  });

  it('marks read up to a given message and never moves the marker back', async () => {
    const g = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Partial', createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }, { userId: bob.id }] } },
    });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await send(alice, `m${i}`, cid(), g.id)).body.data.id);
    const half = await request(app).post(`${conv}/${g.id}/read`).set(auth(bob.id)).send({ messageId: ids[1] });
    expect(half.body.data).toMatchObject({ lastReadMessageId: ids[1], unreadCount: 2 });
    // Other members see where Bob has read up to ("Seen by").
    const seen = await request(app).get(`${conv}/${g.id}`).set(auth(alice.id));
    expect(seen.body.data.members.find((m: { userId: string }) => m.userId === bob.id).lastReadMessageId).toBe(ids[1]);
    expect(seen.body.data.members.find((m: { userId: string }) => m.userId === alice.id).lastReadMessageId).toBe(ids[3]);
    const back = await request(app).post(`${conv}/${g.id}/read`).set(auth(bob.id)).send({ messageId: ids[0] });
    expect(back.body.data.lastReadMessageId).toBe(ids[1]);
  });

  // The hidden one-to-one chat half of this test went with ADR 0030 (no one-to-one chats, no hiding).
  it('brings an archived group back on a new message', async () => {
    const g = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Old', isArchived: true, createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }] } },
    });
    await send(alice, 'back', cid(), g.id);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: g.id } })).isArchived).toBe(false);
  });
});

describe('overlapping sends', () => {
  it('keep the last message and the unread counts right when many people send at once', async () => {
    const people = [alice, bob, carol];
    const g = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Overlap', createdById: alice.id, members: { create: people.map((u, i) => ({ userId: u.id, role: i === 0 ? ('OWNER' as const) : ('MEMBER' as const) })) } },
    });
    await Promise.all(
      people.flatMap((u) =>
        Array.from({ length: 8 }, (_, i) => send(u, `overlap ${i}`, cid(), g.id).then((r) => expect(r.status).toBe(201))),
      ),
    );
    const rows = await prisma.message.findMany({ where: { conversationId: g.id }, orderBy: { id: 'asc' }, select: { id: true, senderId: true } });
    expect(rows).toHaveLength(24);
    const conv = await prisma.conversation.findUniqueOrThrow({ where: { id: g.id } });
    expect(conv.lastMessageId).toBe(rows[rows.length - 1].id); // an older message never takes its place
    for (const m of await prisma.conversationMember.findMany({ where: { conversationId: g.id } })) {
      const lastOwn = [...rows].reverse().find((r) => r.senderId === m.userId)!.id;
      expect(m.lastReadMessageId).toBe(lastOwn);
      expect(m.unreadCount).toBe(rows.filter((r) => r.id > lastOwn && r.senderId !== m.userId).length);
    }
  });
});

describe('paging', () => {
  let pid: string;
  let ids: bigint[];
  beforeAll(async () => {
    const g = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Paging', createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }, { userId: bob.id }] } },
    });
    pid = g.id;
    await prisma.message.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({ conversationId: pid, senderId: alice.id, body: `msg ${i}`, clientId: `page-${tag}-${i}` })),
    });
    ids = (await prisma.message.findMany({ where: { conversationId: pid }, orderBy: { id: 'asc' }, select: { id: true } })).map((m) => m.id);
  });
  const get = (qs: string) => request(app).get(`${conv}/${pid}/messages${qs}`).set(auth(bob.id));

  it('returns the newest 50 oldest-first, then pages back by cursor', async () => {
    const first = await get('');
    const m = first.body.data.messages;
    expect(m).toHaveLength(50);
    expect(m[49].id).toBe(ids[119].toString());
    expect(m[0].id).toBe(ids[70].toString());
    expect(first.body.data.hasMoreBefore).toBe(true);
    const second = await get(`?before=${m[0].id}`);
    expect(second.body.data.messages[49].id).toBe(ids[69].toString());
    const last = await get(`?before=${second.body.data.messages[0].id}`);
    expect(last.body.data.messages).toHaveLength(20);
    expect(last.body.data.hasMoreBefore).toBe(false);
  });

  it('returns messages after an id, oldest first, with a more flag', async () => {
    const res = await get(`?after=${ids[100]}&limit=10`);
    expect(res.body.data.messages.map((x: { id: string }) => x.id)).toEqual(ids.slice(101, 111).map(String));
    expect(res.body.data.hasMoreAfter).toBe(true);
    const tail = await get(`?after=${ids[115]}`);
    expect(tail.body.data.messages).toHaveLength(4);
    expect(tail.body.data.hasMoreAfter).toBe(false);
  });

  it('loads 25 messages each side around one message', async () => {
    const res = await get(`?around=${ids[60]}`);
    const got = res.body.data.messages.map((x: { id: string }) => x.id);
    expect(got).toEqual(ids.slice(35, 86).map(String));
    expect(res.body.data.hasMoreBefore).toBe(true);
    expect(res.body.data.hasMoreAfter).toBe(true);
    expect((await get(`?around=999999999999`)).status).toBe(404);
  });

  it('lists edits and deletes since a time and hides deleted text', async () => {
    const since = new Date(Date.now() - 1000);
    await prisma.message.update({ where: { id: ids[5] }, data: { deletedAt: new Date(), deletedById: alice.id } });
    await prisma.message.update({ where: { id: ids[6] }, data: { editedAt: new Date(), body: 'edited' } });
    const res = await get(`?changedSince=${since.toISOString()}`);
    const byId = new Map(res.body.data.messages.map((x: { id: string }) => [x.id, x]));
    expect(byId.get(ids[5].toString())).toMatchObject({ deleted: true, body: null });
    expect(byId.get(ids[6].toString())).toMatchObject({ body: 'edited' });
    expect(res.body.data.messages).toHaveLength(2);
  });

  it('says when more changes remain than one changedSince answer holds', async () => {
    const g = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Changes', createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }, { userId: bob.id }] } },
    });
    const editedAt = new Date();
    const since = new Date(editedAt.getTime() - 1000).toISOString();
    const at = (qs: string) => request(app).get(`${conv}/${g.id}/messages${qs}`).set(auth(bob.id));
    await prisma.message.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({ conversationId: g.id, senderId: alice.id, body: `ch ${i}`, clientId: `ch-${tag}-${i}`, editedAt })),
    });
    const full = await at(`?changedSince=${since}`);
    expect(full.body.data.messages).toHaveLength(200);
    expect(full.body.data.hasMoreAfter).toBe(false);
    await prisma.message.create({ data: { conversationId: g.id, senderId: alice.id, body: 'ch 200', clientId: `ch-${tag}-200`, editedAt } });
    const over = await at(`?changedSince=${since}`);
    expect(over.body.data.messages).toHaveLength(200);
    expect(over.body.data.hasMoreAfter).toBe(true);
  });

  it('rejects mixed cursors and bad ids', async () => {
    expect((await get(`?before=1&after=2`)).status).toBe(400);
    expect((await get(`?before=abc`)).status).toBe(400);
    expect((await request(app).get(`${conv}/not-a-uuid/messages`).set(auth(bob.id))).status).toBe(404);
  });
});

describe('cleanup job', () => {
  it('erases edit history after 90 days and archives quiet groups after 60', async () => {
    const day = 24 * 3600 * 1000;
    const quiet = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Quiet', createdById: alice.id, lastMessageAt: new Date(Date.now() - 61 * day), members: { create: [{ userId: alice.id, role: 'OWNER' }] } },
    });
    const fresh = await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Fresh', createdById: alice.id, lastMessageAt: new Date(Date.now() - 10 * day), members: { create: [{ userId: alice.id, role: 'OWNER' }] } },
    });
    const direct = await prisma.conversation.create({
      data: { type: 'DIRECT', directKey: `${tag}:old`, createdById: alice.id, lastMessageAt: new Date(Date.now() - 200 * day), members: { create: [{ userId: alice.id }] } },
    });
    const msg = await prisma.message.create({ data: { conversationId: fresh.id, senderId: alice.id, body: 'x', clientId: `edit-${tag}` } });
    const old = await prisma.messageEdit.create({ data: { messageId: msg.id, body: 'old text', editedAt: new Date(Date.now() - 91 * day) } });
    const recent = await prisma.messageEdit.create({ data: { messageId: msg.id, body: 'recent', editedAt: new Date(Date.now() - 5 * day) } });

    const result = await chatCleanup();
    expect(result.editsErased).toBeGreaterThanOrEqual(1);
    expect(await prisma.messageEdit.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.messageEdit.findUnique({ where: { id: recent.id } })).not.toBeNull();
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: quiet.id } })).isArchived).toBe(true);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: fresh.id } })).isArchived).toBe(false);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: direct.id } })).isArchived).toBe(false);
  });
});
