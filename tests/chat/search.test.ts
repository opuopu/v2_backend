import { randomUUID } from 'crypto';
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

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, fullName: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `C72-${tag}-${name}`, fullName, email: `c72-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let alice: U, bob: U, carol: U, sa: U, blockedUser: U;
let groupA: string, groupB: string, directAB: string;
let seq = 0;
const say = async (sender: U, conversationId: string, body: string, extra: Record<string, unknown> = {}) =>
  prisma.message.create({
    data: { conversationId, senderId: sender.id, body, clientId: `s-${tag}-${++seq}`, ...extra },
  });
const find = (as: U, params: Record<string, string>) => request(app).get('/api/v1/chat/search').query(params).set(auth(as.id));
const ids = (res: any) => res.body.data.messages.map((m: any) => m.messageId);

beforeAll(async () => {
  [alice, bob, carol, sa, blockedUser] = await Promise.all([
    mk('alice', `Zorlandia Alice ${tag}`),
    mk('bob', `Zorlandia Bobby ${tag}`),
    mk('carol', `Zorlandia Carol ${tag}`),
    mk('sa', `Zorlandia Admin ${tag}`, { systemRole: 'SUPER_ADMIN' }),
    mk('blk', `Zorlandia Blocked ${tag}`, { accountStatus: 'BLOCKED' }),
  ]);
  const group = async (name: string, members: U[], over: Record<string, unknown> = {}) =>
    (
      await prisma.conversation.create({
        data: {
          type: 'GROUP',
          name,
          createdById: members[0].id,
          members: { create: members.map((m, i) => ({ userId: m.id, role: i === 0 ? ('OWNER' as const) : ('MEMBER' as const) })) },
          ...over,
        },
      })
    ).id;
  groupA = await group(`Project 4402 ${tag}`, [alice, bob]);
  groupB = await group(`Secret board ${tag}`, [carol, bob]);
  directAB = (
    await prisma.conversation.create({
      data: { type: 'DIRECT', directKey: alice.id < bob.id ? `${alice.id}:${bob.id}` : `${bob.id}:${alice.id}`, createdById: alice.id, members: { create: [{ userId: alice.id }, { userId: bob.id }] } },
    })
  ).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C72-${tag}-` } }, select: { id: true } });
  const uids = users.map((u) => u.id);
  await prisma.message.deleteMany({ where: { senderId: { in: uids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: uids } } });
  await prisma.user.deleteMany({ where: { id: { in: uids } } });
  await prisma.$disconnect();
}, 60_000);

describe('message search', () => {
  it('finds messages only in chats the caller is an active member of', async () => {
    const mine = await say(bob, groupA, `deployment checklist ${tag}`);
    const hidden = await say(bob, groupB, `deployment checklist ${tag} confidential`);
    const forAlice = await find(alice, { q: `checklist ${tag}`, type: 'messages' });
    expect(ids(forAlice)).toEqual([mine.id.toString()]);
    expect(ids(await find(carol, { q: `checklist ${tag}`, type: 'messages' }))).toEqual([hidden.id.toString()]);
    expect(ids(await find(sa, { q: `checklist ${tag}`, type: 'messages' }))).toEqual([]);
    expect((await find(alice, { q: 'checklist', in: groupB })).status).toBe(404);
  });

  it('never returns deleted messages or messages of a chat the caller left', async () => {
    const m = await say(bob, groupA, `vanishing words ${tag}`);
    expect(ids(await find(alice, { q: `vanishing ${tag}`, type: 'messages' }))).toEqual([m.id.toString()]);
    await prisma.message.update({ where: { id: m.id }, data: { deletedAt: new Date(), body: null } });
    expect(ids(await find(alice, { q: `vanishing ${tag}`, type: 'messages' }))).toEqual([]);

    const left = await mk('left', `Zorlandia Left ${tag}`);
    const member = await prisma.conversationMember.create({ data: { conversationId: groupA, userId: left.id } });
    const n = await say(bob, groupA, `leftover talk ${tag}`);
    expect(ids(await find(left, { q: `leftover ${tag}`, type: 'messages' }))).toEqual([n.id.toString()]);
    await prisma.conversationMember.update({ where: { id: member.id }, data: { leftAt: new Date() } });
    expect(ids(await find(left, { q: `leftover ${tag}`, type: 'messages' }))).toEqual([]);
  });

  it('matches word forms, partial words and order numbers', async () => {
    const m1 = await say(bob, groupA, `We shipped the deployments yesterday ${tag}`);
    const m2 = await say(bob, groupA, `Order ORD-4402-${tag} is delayed`);
    expect(ids(await find(alice, { q: `deployed ${tag}`, type: 'messages' }))).toContain(m1.id.toString());
    expect(ids(await find(alice, { q: `deploym`, type: 'messages', in: groupA }))).toContain(m1.id.toString());
    expect(ids(await find(alice, { q: `ORD-4402-${tag}`, type: 'messages' }))).toEqual([m2.id.toString()]);
    expect(ids(await find(alice, { q: `4402-${tag}`, type: 'messages' }))).toEqual([m2.id.toString()]);
  });

  it('returns snippets as plain segments, never markup', async () => {
    const m = await say(bob, groupA, `<script>alert(1)</script> please review the quokka report ${tag}`);
    const res = await find(alice, { q: `quokka ${tag}`, type: 'messages' });
    const hit = res.body.data.messages.find((x: any) => x.messageId === m.id.toString());
    expect(hit.snippet.some((p: any) => p.match && p.text.toLowerCase().includes('quokka'))).toBe(true);
    expect(hit.snippet.every((p: any) => typeof p.text === 'string' && !p.text.includes('⟦'))).toBe(true);
    // The text is escaped by the client; the API sends it as data, with no highlight tags added.
    expect(JSON.stringify(hit.snippet)).not.toContain('<mark>');
    expect(hit).toMatchObject({ conversationId: groupA, sender: { id: bob.id }, hasFile: false });
  });

  it('ranks more relevant messages first', async () => {
    const weak = await say(bob, groupA, `lunch order: pizza and salad ${tag}`);
    const strong = await say(bob, groupA, `pizza pizza pizza pizza ${tag}`);
    const res = await find(alice, { q: `pizza`, type: 'messages', in: groupA });
    const order = ids(res);
    expect(order.indexOf(strong.id.toString())).toBeLessThan(order.indexOf(weak.id.toString()));
    expect(order.indexOf(strong.id.toString())).toBeGreaterThanOrEqual(0);
  });

  it('filters by sender, chat, file, mention and date', async () => {
    const fromBob = await say(bob, groupA, `filter probe ${tag} bob`);
    const fromAlice = await say(alice, groupA, `filter probe ${tag} alice`, { mentionIds: [bob.id] });
    const withFile = await say(alice, directAB, `filter probe ${tag} file`);
    await prisma.messageAttachment.create({ data: { messageId: withFile.id, fileKey: `CHAT_ATTACHMENT/${alice.id}/${randomUUID()}-a.png`, name: 'a.png', mimeType: 'image/png', sizeBytes: 5 } });
    const q = `filter probe ${tag}`;
    expect(ids(await find(alice, { q, type: 'messages', from: bob.id }))).toEqual([fromBob.id.toString()]);
    expect(ids(await find(alice, { q, type: 'messages', in: directAB }))).toEqual([withFile.id.toString()]);
    expect(ids(await find(alice, { q, type: 'messages', hasFile: 'true' }))).toEqual([withFile.id.toString()]);
    expect(ids(await find(bob, { q, type: 'messages', mentionsMe: 'true' }))).toEqual([fromAlice.id.toString()]);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    expect(ids(await find(alice, { q, type: 'messages', after: tomorrow }))).toEqual([]);
    expect(ids(await find(alice, { q, type: 'messages', before: tomorrow })).length).toBe(3);
    // A one-to-one result is labelled with the other person.
    const direct = (await find(alice, { q, type: 'messages', in: directAB })).body.data.messages[0];
    expect(direct.conversationName).toBe(`Zorlandia Bobby ${tag}`);
  });

  it('validates the query', async () => {
    expect((await find(alice, { q: 'a' })).status).toBe(400);
    expect((await find(alice, { q: 'ok', from: 'nope' })).status).toBe(400);
    expect((await request(app).get('/api/v1/chat/search?q=hello')).status).toBe(401);
  });
});

describe('group and people search', () => {
  it('finds my groups by partial word and by typo, and not groups I am not in', async () => {
    const partial = await find(alice, { q: 'proj', type: 'groups' });
    expect(partial.body.data.groups.map((g: any) => g.id)).toContain(groupA);
    const typo = await find(alice, { q: `Projct 4402 ${tag}`, type: 'groups' });
    expect(typo.body.data.groups.map((g: any) => g.id)).toContain(groupA);
    const other = await find(alice, { q: `Secret board ${tag}`, type: 'groups' });
    expect(other.body.data.groups.map((g: any) => g.id)).not.toContain(groupB);
    expect((await find(sa, { q: `Project 4402 ${tag}`, type: 'groups' })).body.data.groups).toEqual([]);
  });

  it('labels archived groups and lists them after active ones', async () => {
    const old = await prisma.conversation.create({
      data: { type: 'GROUP', name: `Project 4402 old ${tag}`, isArchived: true, createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }] } },
    });
    const res = await find(alice, { q: `Project 4402 ${tag}`, type: 'groups' });
    const list = res.body.data.groups;
    expect(list.find((g: any) => g.id === old.id).isArchived).toBe(true);
    expect(list.findIndex((g: any) => g.id === groupA)).toBeLessThan(list.findIndex((g: any) => g.id === old.id));
  });

  it('finds active colleagues with safe fields, and the open chat with them', async () => {
    const res = await find(alice, { q: `Zorlandia Bob`, type: 'people' });
    const people = res.body.data.people;
    expect(people.map((p: any) => p.id)).toContain(bob.id);
    const bobHit = people.find((p: any) => p.id === bob.id);
    expect(Object.keys(bobHit).sort()).toEqual(['directConversationId', 'employeeId', 'fullName', 'id']);
    expect(bobHit.directConversationId).toBe(directAB);
    const names = people.map((p: any) => p.id);
    expect(names).not.toContain(alice.id);
    expect(names).not.toContain(blockedUser.id);
    const partial = await find(alice, { q: `Carl ${tag}`, type: 'people' });
    expect(partial.body.data.people.map((p: any) => p.id)).toContain(carol.id);
    expect(partial.body.data.people.find((p: any) => p.id === carol.id).directConversationId).toBeNull();
  });
});

describe('speed', () => {
  it('answers a message search over 100,000 rows well under 300 ms', async () => {
    const perf = await prisma.conversation.create({
      data: { type: 'GROUP', name: `Perf ${tag}`, createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }] } },
    });
    try {
      await prisma.$executeRaw`
        INSERT INTO messages ("conversationId", "senderId", body, "clientId", "createdAt")
        SELECT ${perf.id}::uuid, ${alice.id}::uuid,
               'status ' || md5(g::text) || ' ' || md5((g * 7)::text) || ' update number ' || g,
               'perf-' || g, now() - (g || ' seconds')::interval
        FROM generate_series(1, 100000) g`;
      await say(alice, perf.id, `the needle${tag} is here`);
      await prisma.$executeRawUnsafe('VACUUM ANALYZE messages');

      // The first request pays one-off costs (org tree, query plan). The second is the steady state.
      const t0 = Date.now();
      const cold = await find(alice, { q: `needle${tag}`, type: 'messages' });
      const coldMs = Date.now() - t0;
      const t1 = Date.now();
      const warm = await find(alice, { q: `needle${tag}`, type: 'messages' });
      const warmMs = Date.now() - t1;
      const t2 = Date.now();
      await find(alice, { q: 'Perf', type: 'groups' });
      console.log(`100,000 rows: first message search ${coldMs} ms, repeat ${warmMs} ms, group search ${Date.now() - t2} ms`);
      expect(cold.body.data.messages).toHaveLength(1);
      expect(warm.body.data.messages).toHaveLength(1);
      expect(warmMs).toBeLessThan(300);
      expect(coldMs).toBeLessThan(1500);
    } finally {
      // messages.replyToId has no index, so deleting 100,000 rows would scan the table for each one.
      // A temporary index keeps the clean-up fast.
      await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS tmp_perf_reply_idx ON messages ("replyToId")');
      await prisma.message.deleteMany({ where: { conversationId: perf.id } });
      await prisma.$executeRawUnsafe('DROP INDEX IF EXISTS tmp_perf_reply_idx');
    }
  }, 120_000);
});
