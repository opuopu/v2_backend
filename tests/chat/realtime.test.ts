import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sent: [] as { users: string[]; event: any }[],
  online: [] as string[],
}));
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
    onlineUsers: async (ids: string[]) => ids.filter((id) => state.online.includes(id)),
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const base = '/api/v1/conversations';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const mk = (name: string, over: Record<string, unknown> = {}) =>
  prisma.user.create({
    data: {
      employeeId: `C69-${tag}-${name}`,
      fullName: `Rt ${name}`,
      email: `c69-${tag}-${name}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });

let a: { id: string }, b: { id: string }, c: { id: string }, gone: { id: string }, blocked: { id: string }, outsider: { id: string }, sa: { id: string };
let groupId: string;

beforeAll(async () => {
  [a, b, c, gone, blocked, outsider, sa] = await Promise.all([
    mk('a'),
    mk('b'),
    mk('c'),
    mk('gone'),
    mk('blocked', { accountStatus: 'BLOCKED' }),
    mk('outsider'),
    mk('sa', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const g = await prisma.conversation.create({
    data: {
      type: 'GROUP',
      name: 'Realtime',
      createdById: a.id,
      members: {
        create: [
          { userId: a.id, role: 'OWNER' },
          { userId: b.id },
          { userId: c.id },
          { userId: blocked.id },
          { userId: gone.id, leftAt: new Date() },
        ],
      },
    },
  });
  groupId = g.id;
});

beforeEach(() => {
  state.sent.length = 0;
  state.online = [];
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C69-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('who receives chat events', () => {
  it('names only current, active members, never a removed or blocked one', async () => {
    await request(app).post(`${base}/${groupId}/messages`).set(auth(a.id)).send({ clientId: `rt-${tag}-1234`, body: 'hi' });
    const named = state.sent.flatMap((s) => s.users);
    expect([...new Set(named)].sort()).toEqual([a.id, b.id, c.id].sort());
    expect(named).not.toContain(gone.id);
    expect(named).not.toContain(blocked.id);
    // One broadcast call for the message, not one per member.
    expect(state.sent.filter((s) => s.event.type === 'message')).toHaveLength(1);
  });
});

describe('typing', () => {
  it('goes to the other members only, and is not stored', async () => {
    const before = await prisma.message.count({ where: { conversationId: groupId } });
    const res = await request(app).post(`${base}/${groupId}/typing`).set(auth(a.id));
    expect(res.status).toBe(200);
    const evt = state.sent.find((s) => s.event.type === 'typing')!;
    expect(evt.users.sort()).toEqual([b.id, c.id].sort());
    expect(evt.event).toMatchObject({ conversationId: groupId, userId: a.id });
    expect(await prisma.message.count({ where: { conversationId: groupId } })).toBe(before);
  });

  it('is refused for non-members, a removed member, Super Admin and a blocked user', async () => {
    for (const u of [outsider, gone, sa]) {
      expect((await request(app).post(`${base}/${groupId}/typing`).set(auth(u.id))).status).toBe(404);
    }
    expect((await request(app).post(`${base}/${groupId}/typing`).set(auth(blocked.id))).status).toBe(401);
    expect(state.sent).toHaveLength(0);
  });

  it('is rate limited', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await request(app).post(`${base}/${groupId}/typing`).set(auth(c.id))).status);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes[5]).toBe(429);
  });
});

describe('presence', () => {
  it('lists which active members are online, for members only', async () => {
    state.online = [b.id, outsider.id, blocked.id];
    const res = await request(app).get(`${base}/${groupId}/presence`).set(auth(a.id));
    expect(res.status).toBe(200);
    expect(res.body.data.online).toEqual([b.id]);
    expect((await request(app).get(`${base}/${groupId}/presence`).set(auth(outsider.id))).status).toBe(404);
    expect((await request(app).get(`${base}/${groupId}/presence`).set(auth(sa.id))).status).toBe(404);
  });
});
