import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ sent: [] as { users: string[]; event: any }[] }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (users: string[], event: unknown) => {
    state.sent.push({ users, event });
  };
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MA-${tag}-${name}`, fullName: `All ${name}`, email: `ma-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let owner: U, admin: U, m1: U, m2: U, m3: U, m4: U, blocked: U;
let large: string, small: string, project: string, direct: string;

const send = (as: U, id: string, body: string, extra: Record<string, unknown> = {}) =>
  request(app).post(`/api/v1/conversations/${id}/messages`).set(auth(as.id)).send({ clientId: cid(), body, ...extra });
const mentionsOf = async (messageId: string) =>
  (await prisma.message.findUniqueOrThrow({ where: { id: BigInt(messageId) }, select: { mentionIds: true } })).mentionIds;
const notified = (userId: string, conversationId: string) =>
  prisma.notification.count({ where: { recipientId: userId, type: 'CHAT_MENTION', payload: { path: ['conversationId'], equals: conversationId } } });

beforeAll(async () => {
  [owner, admin, m1, m2, m3, m4, blocked] = await Promise.all(['owner', 'admin', 'm1', 'm2', 'm3', 'm4', 'blocked'].map(mk));
  await prisma.user.update({ where: { id: blocked.id }, data: { accountStatus: 'BLOCKED' } });
  const make = async (type: 'GROUP' | 'PROJECT', name: string, people: { u: U; role?: 'OWNER' | 'ADMIN' }[]) =>
    (await prisma.conversation.create({ data: { type, name, createdById: owner.id, members: { create: people.map((p) => ({ userId: p.u.id, role: p.role ?? 'MEMBER' })) } } })).id;
  // 7 people incl. one blocked: above the "large group" line of 5.
  large = await make('GROUP', 'Large', [{ u: owner, role: 'OWNER' }, { u: admin, role: 'ADMIN' }, { u: m1 }, { u: m2 }, { u: m3 }, { u: m4 }, { u: blocked }]);
  small = await make('GROUP', 'Small', [{ u: owner, role: 'OWNER' }, { u: m1 }, { u: m2 }]);
  project = await make('PROJECT', 'Project', [{ u: m1 }, { u: m2 }, { u: m3 }, { u: m4 }, { u: admin }, { u: owner }]);
  direct = (await prisma.conversation.create({ data: { type: 'DIRECT', directKey: `${tag}:d`, createdById: owner.id, members: { create: [{ userId: owner.id }, { userId: m1.id }] } } })).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `MA-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('@all', () => {
  it('lets an owner notify every active member once, but not the sender or a blocked person', async () => {
    const res = await send(owner, large, '@all meeting at 3', { mentionAll: true });
    expect(res.status).toBe(201);
    const ids = await mentionsOf(res.body.data.id);
    expect(new Set(ids)).toEqual(new Set([admin.id, m1.id, m2.id, m3.id, m4.id]));
    for (const u of [admin, m1, m4]) expect(await notified(u.id, large)).toBe(1);
    expect(await notified(owner.id, large)).toBe(0);
    expect(await notified(blocked.id, large)).toBe(0);
  });

  it('merges with named mentions without notifying anyone twice', async () => {
    const res = await send(admin, large, '@all and @All m1', { mentionAll: true, mentionIds: [m1.id] });
    expect(res.status).toBe(201);
    const ids = await mentionsOf(res.body.data.id);
    expect(ids.filter((i) => i === m1.id)).toHaveLength(1);
    expect(ids).toContain(owner.id);
  });

  it('refuses an ordinary member in a large group, and sends nothing', async () => {
    const before = await prisma.message.count({ where: { conversationId: large } });
    const res = await send(m1, large, '@all hello', { mentionAll: true });
    expect(res.status).toBe(403);
    expect(await prisma.message.count({ where: { conversationId: large } })).toBe(before);
  });

  it('lets any member do it in a small group', async () => {
    const res = await send(m1, small, '@all lunch?', { mentionAll: true });
    expect(res.status).toBe(201);
    expect(new Set(await mentionsOf(res.body.data.id))).toEqual(new Set([owner.id, m2.id]));
  });

  it('lets any member do it in a project chat', async () => {
    const res = await send(m3, project, '@all update', { mentionAll: true });
    expect(res.status).toBe(201);
    expect((await mentionsOf(res.body.data.id)).length).toBe(5);
  });

  it('is refused in an old one-to-one chat, which is gone (ADR 0030: 404, was 400)', async () => {
    const res = await send(owner, direct, '@all', { mentionAll: true });
    expect(res.status).toBe(404);
  });

  it('a retry does not use up the daily allowance, and the sixth in a day is refused', async () => {
    const clientId = cid();
    const first = await request(app).post(`/api/v1/conversations/${small}/messages`).set(auth(m2.id)).send({ clientId, body: '@all one', mentionAll: true });
    expect(first.status).toBe(201);
    for (let i = 0; i < 3; i++) expect((await request(app).post(`/api/v1/conversations/${small}/messages`).set(auth(m2.id)).send({ clientId, body: '@all one', mentionAll: true })).status).toBe(200);
    for (let i = 2; i <= 5; i++) expect((await send(m2, small, `@all ${i}`, { mentionAll: true })).status).toBe(201);
    const sixth = await send(m2, small, '@all six', { mentionAll: true });
    expect(sixth.status).toBe(429);
    // An ordinary message is still fine.
    expect((await send(m2, small, 'no mention')).status).toBe(201);
  });
});
