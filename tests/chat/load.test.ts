import { randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Load test for the chat API (T-080). It is slow and writes a few thousand rows, so it only runs when asked:
//   CHAT_LOAD_TEST=1 npx vitest run tests/chat/load.test.ts
// It drives the real Express app and the real database in process. There is no network between the
// "browsers" and the API, so the numbers show the server's own work: the application code, the
// database queries and the connection pool (10 connections).

const published = vi.hoisted(() => ({ messages: 0, fanout: 0, other: 0 }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (users: string[], event: { type?: string }) => {
    if (event?.type === 'message') {
      published.messages += 1;
      published.fanout += users.length;
    } else published.other += 1;
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const enabled = process.env.CHAT_LOAD_TEST === '1';
// One listening server for the whole run, as in production. supertest would otherwise open a new one per request.
const server = http.createServer(app);
const api = () => request(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
};
const summary = (label: string, ms: number[]) => ({ label, requests: ms.length, p50: Math.round(percentile(ms, 50)), p95: Math.round(percentile(ms, 95)), max: Math.round(Math.max(...ms)) });
// At most 100 requests are on the wire at once; the rest wait their turn, as they would behind nginx or a
// browser's own connection limit. (This machine refuses 300 connections opened in the same instant.)
// Times are taken from the moment the client asks, so waiting in line counts against the result.
const MAX_IN_FLIGHT = 100;
let inFlight = 0;
const waiting: (() => void)[] = [];
const acquire = async () => {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
  inFlight += 1;
};
const release = () => {
  inFlight -= 1;
  waiting.shift()?.();
};
const timed = async <T>(into: number[], run: () => Promise<T>): Promise<T> => {
  const t = performance.now();
  await acquire();
  try {
    return await run();
  } finally {
    release();
    into.push(performance.now() - t);
  }
};

const makeUsers = async (count: number, prefix: string) => {
  const users = Array.from({ length: count }, (_, i) => ({ id: randomUUID(), n: i }));
  await prisma.user.createMany({
    data: users.map((u) => ({ id: u.id, employeeId: `C80L-${tag}-${prefix}${u.n}`, fullName: `Load ${prefix}${u.n}`, email: `c80l-${tag}-${prefix}${u.n}@example.test`, accountStatus: 'ACTIVE' as const })),
  });
  return users.map((u) => u.id);
};

const makeGroups = async (userIds: string[], perGroup: number, owner: string) => {
  const groups: { id: string; members: string[] }[] = [];
  for (let i = 0; i < userIds.length; i += perGroup) {
    const members = userIds.slice(i, i + perGroup);
    const g = await prisma.conversation.create({
      data: {
        type: 'GROUP',
        name: `Load ${tag}-${i / perGroup}`,
        createdById: members[0] ?? owner,
        members: { create: members.map((userId, k) => ({ userId, role: k === 0 ? ('OWNER' as const) : ('MEMBER' as const) })) },
      },
    });
    groups.push({ id: g.id, members });
  }
  return groups;
};

afterAll(async () => {
  if (!enabled) return;
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C80L-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  // messages.replyToId has no index; a temporary one keeps deleting thousands of rows quick.
  await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS tmp_load_reply_idx ON messages ("replyToId")');
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.$executeRawUnsafe('DROP INDEX IF EXISTS tmp_load_reply_idx');
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
}, 120_000);

describe.skipIf(!enabled)('chat load test', () => {
  beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)));
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('50 people sending at once: nothing lost, nothing doubled, counts right, publishes fan out once per message', async () => {
    const userIds = await makeUsers(50, 'a');
    const groups = await makeGroups(userIds, 10, userIds[0]);
    const PER_USER = 10;
    const latency: number[] = [];
    const retries: number[] = [];
    let failures = 0;

    const started = performance.now();
    await Promise.all(
      groups.flatMap((g) =>
        g.members.map(async (me) => {
          for (let i = 0; i < PER_USER; i++) {
            const clientId = `load-${me.slice(0, 8)}-${i}`;
            const res = await timed(latency, () => api().post(`/api/v1/conversations/${g.id}/messages`).set(auth(me)).send({ clientId, body: `message ${i} from ${me.slice(0, 4)}` }));
            if (res.status !== 201) failures += 1;
            if (i === 0) {
              // A double click or a retry after a slow answer: the same clientId again.
              const again = await timed(retries, () => api().post(`/api/v1/conversations/${g.id}/messages`).set(auth(me)).send({ clientId, body: `message ${i} from ${me.slice(0, 4)}` }));
              if (again.status !== 200) failures += 1;
            }
          }
        }),
      ),
    );
    const seconds = (performance.now() - started) / 1000;

    expect(failures).toBe(0);
    const total = userIds.length * PER_USER;
    expect(await prisma.message.count({ where: { senderId: { in: userIds } } })).toBe(total);
    expect(published.messages).toBe(total); // a retry publishes nothing
    expect(published.fanout).toBe(total * 10);

    for (const g of groups) {
      const rows = await prisma.message.findMany({ where: { conversationId: g.id }, orderBy: { id: 'asc' }, select: { id: true, senderId: true } });
      expect(rows).toHaveLength(g.members.length * PER_USER);
      const conv = await prisma.conversation.findUniqueOrThrow({ where: { id: g.id } });
      expect(conv.lastMessageId).toBe(rows[rows.length - 1].id);
      const members = await prisma.conversationMember.findMany({ where: { conversationId: g.id } });
      for (const m of members) {
        // Sending marks the sender's own copy read, so what is unread is what others wrote after their last message.
        const lastOwn = [...rows].reverse().find((r) => r.senderId === m.userId)!.id;
        expect(m.unreadCount).toBe(rows.filter((r) => r.id > lastOwn && r.senderId !== m.userId).length);
      }
    }
    const s = summary('send, 50 users at once', latency);
    console.log(`LOAD RESULT ${JSON.stringify({ ...s, retries: summary('send retry', retries), messages: total, seconds: Number(seconds.toFixed(1)), perSecond: Number((total / seconds).toFixed(1)) })}`);
    expect(s.p95).toBeLessThan(2000);
  }, 300_000);

  it('300 clients reconnecting together: everyone catches up, no errors', async () => {
    const userIds = await makeUsers(300, 'b');
    const groups = await makeGroups(userIds, 15, userIds[0]);
    // A backlog in each group: 40 messages, of which each client saw the first 30 before it dropped.
    const sender = (g: { members: string[] }, i: number) => g.members[i % g.members.length];
    for (const g of groups) {
      await prisma.message.createMany({
        data: Array.from({ length: 40 }, (_, i) => ({ conversationId: g.id, senderId: sender(g, i), body: `backlog ${i}`, clientId: `bl-${g.id.slice(0, 8)}-${i}` })),
      });
      const last = await prisma.message.findFirstOrThrow({ where: { conversationId: g.id }, orderBy: { id: 'desc' } });
      await prisma.conversation.update({ where: { id: g.id }, data: { lastMessageId: last.id, lastMessageAt: new Date() } });
      await prisma.conversationMember.updateMany({ where: { conversationId: g.id }, data: { unreadCount: 10 } });
    }
    const seen = new Map<string, bigint>();
    for (const g of groups) {
      const rows = await prisma.message.findMany({ where: { conversationId: g.id }, orderBy: { id: 'asc' }, select: { id: true } });
      seen.set(g.id, rows[29].id);
    }

    const t = { after: [] as number[], changed: [] as number[], read: [] as number[], list: [] as number[], unread: [] as number[], whole: [] as number[] };
    let failures = 0;
    const bad = (status: number, ok = 200) => {
      if (status !== ok) failures += 1;
    };
    const started = performance.now();
    await Promise.all(
      groups.flatMap((g) =>
        g.members.map(async (me) => {
          const begin = performance.now();
          const h = auth(me);
          // What the browser does when the connection comes back (CHAT-10): fetch what was missed, then catch up on edits and read state.
          const after = await timed(t.after, () => api().get(`/api/v1/conversations/${g.id}/messages?after=${seen.get(g.id)}&limit=100`).set(h));
          bad(after.status);
          expect(after.body.data.messages).toHaveLength(10);
          const [changed, list, unread] = await Promise.all([
            timed(t.changed, () => api().get(`/api/v1/conversations/${g.id}/messages?changedSince=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`).set(h)),
            timed(t.list, () => api().get('/api/v1/conversations?limit=50').set(h)),
            timed(t.unread, () => api().get('/api/v1/chat/unread').set(h)),
          ]);
          bad(changed.status);
          bad(list.status);
          bad(unread.status);
          const read = await timed(t.read, () => api().post(`/api/v1/conversations/${g.id}/read`).set(h).send({}));
          bad(read.status);
          t.whole.push(performance.now() - begin);
        }),
      ),
    );
    const seconds = (performance.now() - started) / 1000;
    expect(failures).toBe(0);

    const members = await prisma.conversationMember.findMany({ where: { userId: { in: userIds } }, select: { unreadCount: true } });
    expect(members.every((m) => m.unreadCount === 0)).toBe(true);
    const out = {
      clients: userIds.length,
      requests: t.after.length + t.changed.length + t.list.length + t.unread.length + t.read.length,
      seconds: Number(seconds.toFixed(1)),
      catchUpAfter: summary('after', t.after),
      changedSince: summary('changedSince', t.changed),
      list: summary('list', t.list),
      unread: summary('unread', t.unread),
      read: summary('read', t.read),
      wholeReconnect: summary('per client, all four calls', t.whole),
    };
    console.log(`LOAD RESULT ${JSON.stringify(out)}`);
    // 300 clients in the same instant is the worst case (real clients reconnect with random delays). On a development
    // machine with a 10-connection pool the whole storm clears in about 7 seconds. The bound guards against a slowdown.
    expect(out.wholeReconnect.p95).toBeLessThan(10_000);
  }, 300_000);
});
