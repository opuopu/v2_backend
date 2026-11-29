import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as { userIds: string[]; event: Record<string, unknown> }[]);
const onlineNow = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (userIds: string[], event: Record<string, unknown>) => {
    sent.push({ userIds, event });
  };
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async (ids: string[]) => ids.filter((id) => onlineNow.ids.includes(id)),
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

// T-144: last seen, with privacy (ADR 0028).
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `LS-${tag}-${name}-${randomUUID().slice(0, 4)}`, fullName: `Ls ${name}`, email: `ls-${tag}-${name}-${randomUUID().slice(0, 4)}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let a: U, b: U, stranger: U;
let directId: string; // a group shared by a and b (ADR 0030: groups only)
const seenAt = new Date(Date.now() - 3 * 60_000);
const presence = (as: U) => request(app).get(`/api/v1/conversations/${directId}/presence`).set(auth(as.id));

beforeEach(async () => {
  [a, b, stranger] = await Promise.all([mk('a', { lastSeenAt: seenAt }), mk('b', { lastSeenAt: seenAt }), mk('stranger', { lastSeenAt: seenAt })]);
  directId = (
    await prisma.conversation.create({ data: { type: 'GROUP', name: 'Ls', createdById: a.id, members: { create: [{ userId: a.id, role: 'OWNER' }, { userId: b.id }] } } })
  ).id;
  sent.length = 0;
  onlineNow.ids = [];
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `LS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('last seen', () => {
  it('is shown to a person who shares a conversation, and not while the person is online', async () => {
    const res = await presence(a);
    expect(res.status).toBe(200);
    expect(res.body.data.lastSeen).toEqual({ [b.id]: seenAt.toISOString() });
    onlineNow.ids = [b.id];
    const live = await presence(a);
    expect(live.body.data.online).toEqual([b.id]);
    expect(live.body.data.lastSeen).toEqual({});
  });

  it('is never given to a stranger with no shared conversation, nor in the user list', async () => {
    const res = await presence(stranger);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('lastSeen');
    const admin = await mk('admin', { systemRole: 'SUPER_ADMIN' });
    const list = await request(app).get('/api/v1/users').query({ search: `LS-${tag}` }).set(auth(admin.id));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toMatch(/lastSeen|showLastSeen/);
  });

  it('hides it from others when the person turns it off', async () => {
    const off = await request(app).patch('/api/v1/users/me/privacy-settings').set(auth(b.id)).send({ showLastSeen: false });
    expect(off.status).toBe(200);
    expect(off.body.data).toMatchObject({ showLastSeen: false });
    expect((await presence(a)).body.data.lastSeen).toEqual({});
  });

  it('stops a person who hides theirs from seeing anyone else', async () => {
    await request(app).patch('/api/v1/users/me/privacy-settings').set(auth(a.id)).send({ showLastSeen: false });
    expect((await presence(a)).body.data.lastSeen).toEqual({});
    expect((await request(app).get('/api/v1/users/me/settings').set(auth(a.id))).body.data).toMatchObject({ showLastSeen: false });
  });

  it('refuses unknown settings fields', async () => {
    const res = await request(app).patch('/api/v1/users/me/privacy-settings').set(auth(a.id)).send({ showLastSeen: true, lastSeenAt: null });
    expect(res.status).toBe(400);
  });

  it('writes the heartbeat at most once a minute, but always when the tab closes', async () => {
    const fresh = await mk('fresh');
    const first = await request(app).post('/api/v1/chat/seen').set(auth(fresh.id)).send({});
    expect(first.body.data).toEqual({ written: true });
    const at = (await prisma.user.findUniqueOrThrow({ where: { id: fresh.id } })).lastSeenAt;
    const second = await request(app).post('/api/v1/chat/seen').set(auth(fresh.id)).send({});
    expect(second.body.data).toEqual({ written: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: fresh.id } })).lastSeenAt).toEqual(at);
    // A minute later the next heartbeat writes again.
    await prisma.user.update({ where: { id: fresh.id }, data: { lastSeenAt: new Date(Date.now() - 61_000) } });
    expect((await request(app).post('/api/v1/chat/seen').set(auth(fresh.id)).send({})).body.data).toEqual({ written: true });
    expect((await request(app).post('/api/v1/chat/seen').set(auth(fresh.id)).send({ closing: true })).body.data).toEqual({ written: true });
  });

  it('tells only people who share a group to reload presence when a tab closes, without the time', async () => {
    await request(app).post('/api/v1/chat/seen').set(auth(a.id)).send({ closing: true });
    const event = sent.find((s) => s.event.type === 'presence');
    expect(event?.userIds).toEqual([b.id]);
    expect(event?.event).toEqual({ type: 'presence', userId: a.id });
  });
});
