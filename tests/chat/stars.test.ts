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
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `ST-${tag}-${name}`, fullName: `Star ${name}`, email: `st-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, sa: U;
let groupId: string, directId: string;

const text = async (as: U, body: string, id = groupId) => {
  const res = await request(app).post(`/api/v1/conversations/${id}/messages`).set(auth(as.id)).send({ clientId: cid(), body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const star = (as: U | null, id: string) => {
  const r = request(app).put(`/api/v1/messages/${id}/star`);
  return (as ? r.set(auth(as.id)) : r).send({});
};
const unstar = (as: U, id: string) => request(app).delete(`/api/v1/messages/${id}/star`).set(auth(as.id));
const starred = (as: U | null, query = '') => {
  const r = request(app).get(`/api/v1/chat/starred${query}`);
  return as ? r.set(auth(as.id)) : r;
};
const idsIn = (as: U, id = groupId) => request(app).get(`/api/v1/conversations/${id}/stars`).set(auth(as.id));
const bodies = async (as: U, query = '') => ((await starred(as, query)).body.data.items as any[]).map((i) => i.message.body);

beforeAll(async () => {
  [owner, member, outsider, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  groupId = (await prisma.conversation.create({ data: { type: 'GROUP', name: 'Stars group', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }] } } })).id;
  directId = (await prisma.conversation.create({ data: { type: 'DIRECT', directKey: `${tag}:d`, createdById: owner.id, members: { create: [{ userId: owner.id }, { userId: member.id }] } } })).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `ST-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  const owned = (await prisma.conversation.findMany({ where: { createdById: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: owned } }, data: { lastMessageId: null } });
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: owned } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('star and unstar', () => {
  it('stars any message in my chat, privately, and is safe to repeat', async () => {
    const m = await text(member, 'phone 555-0100');
    expect((await star(owner, m.id)).body.data).toEqual({ messageId: m.id, starred: true });
    expect((await star(owner, m.id)).status).toBe(200);
    expect(await prisma.messageStar.count({ where: { userId: owner.id, messageId: BigInt(m.id) } })).toBe(1);
    // Nobody else sees it: not the sender, not in the message view, not in their list.
    expect(await bodies(member)).toEqual([]);
    expect(JSON.stringify((await request(app).get(`/api/v1/conversations/${groupId}/messages`).set(auth(member.id))).body)).not.toContain('starred');
    expect((await idsIn(member)).body.data.messageIds).toEqual([]);
    expect((await idsIn(owner)).body.data.messageIds).toContain(m.id);
    expect((await unstar(owner, m.id)).body.data).toEqual({ messageId: m.id, starred: false });
    expect((await unstar(owner, m.id)).status).toBe(200);
    expect(await bodies(owner)).toEqual([]);
  });

  it('refuses a deleted message and a system message', async () => {
    const gone = await text(owner, 'oops');
    await request(app).delete(`/api/v1/messages/${gone.id}`).set(auth(owner.id));
    expect((await star(owner, gone.id)).status).toBe(409);
    const sys = await prisma.message.create({ data: { conversationId: groupId, senderId: owner.id, type: 'SYSTEM', clientId: `sys-${cid()}`, body: 'Someone joined' }, select: { id: true } });
    expect((await star(owner, sys.id.toString())).status).toBe(403);
  });
});

describe('the starred list', () => {
  it('lists newest message first with its chat, and pages with a cursor', async () => {
    await prisma.messageStar.deleteMany({ where: { userId: owner.id } });
    const a = await text(owner, 'first in group');
    const b = await text(member, 'second in group');
    // A star left on an old one-to-one chat (ADR 0030) is never listed and cannot be changed.
    const c = await prisma.message.create({ data: { conversationId: directId, senderId: owner.id, clientId: `d-${cid()}`, body: 'a direct note' }, select: { id: true } });
    await prisma.messageStar.create({ data: { userId: owner.id, messageId: c.id } });
    for (const m of [a, b]) await star(owner, m.id);
    expect((await star(owner, c.id.toString())).status).toBe(404);
    expect((await idsIn(owner, directId)).status).toBe(404);
    const all = (await starred(owner)).body.data;
    expect(all.items.map((i: any) => i.message.body)).toEqual(['second in group', 'first in group']);
    expect(all.items[0].conversation).toMatchObject({ id: groupId, type: 'GROUP', title: 'Stars group' });
    expect(all.nextBefore).toBeNull();

    const p1 = (await starred(owner, '?limit=1')).body.data;
    expect(p1.items).toHaveLength(1);
    expect(p1.nextBefore).not.toBeNull();
    const p2 = (await starred(owner, `?limit=1&before=${p1.nextBefore}`)).body.data;
    expect(p2.items.map((i: any) => i.message.body)).toEqual(['first in group']);
    expect(p2.nextBefore).toBeNull();
    // The other member's own list is separate.
    expect(await bodies(member)).toEqual([]);
  });

  it('drops a message once it is deleted', async () => {
    const m = await text(owner, 'will be deleted');
    await star(owner, m.id);
    expect(await bodies(owner)).toContain('will be deleted');
    await request(app).delete(`/api/v1/messages/${m.id}`).set(auth(owner.id));
    const after = JSON.stringify((await starred(owner)).body);
    expect(after).not.toContain('will be deleted');
    expect((await idsIn(owner)).body.data.messageIds).not.toContain(m.id);
  });

  it('hides a chat’s stars while the person is out of it, and shows them again on return', async () => {
    const m = await text(owner, 'member keeps this');
    await star(member, m.id);
    expect(await bodies(member)).toContain('member keeps this');
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: member.id }, data: { leftAt: new Date() } });
    expect(JSON.stringify((await starred(member)).body)).not.toContain('member keeps this');
    expect((await star(member, m.id)).status).toBe(404);
    expect((await idsIn(member)).status).toBe(404);
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: member.id }, data: { leftAt: null } });
    expect(await bodies(member)).toContain('member keeps this');
  });

  it('shows a non-member and the Super Admin nothing, and needs a login', async () => {
    for (const who of [outsider, sa]) {
      const res = await starred(who);
      expect(res.status).toBe(200);
      expect(res.body.data.items).toEqual([]);
    }
    expect((await starred(null)).status).toBe(401);
    expect((await starred(owner, '?before=abc')).status).toBeGreaterThanOrEqual(400);
    expect((await starred(owner, '?limit=500')).status).toBeGreaterThanOrEqual(400);
  });
});

describe('who may star', () => {
  it('refuses a non-member, the Super Admin and no login, and stars nothing', async () => {
    const m = await text(owner, 'members only');
    for (const who of [outsider, sa]) {
      expect((await star(who, m.id)).status).toBe(404);
      expect((await unstar(who, m.id)).status).toBe(404);
      expect((await idsIn(who)).status).toBe(404);
    }
    expect((await star(null, m.id)).status).toBe(401);
    expect(await prisma.messageStar.count({ where: { userId: { in: [outsider.id, sa.id] } } })).toBe(0);
    expect((await star(owner, 'abc')).status).toBe(404);
  });
});

describe('the limit', () => {
  it('stops at 1,000 stars per person', async () => {
    await prisma.messageStar.deleteMany({ where: { userId: owner.id } });
    const base = Date.now();
    await prisma.message.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({ conversationId: groupId, senderId: member.id, clientId: `bulk-${base}-${i}`, body: `bulk ${i}` })),
    });
    const bulk = await prisma.message.findMany({ where: { conversationId: groupId, clientId: { startsWith: `bulk-${base}-` } }, select: { id: true } });
    await prisma.messageStar.createMany({ data: bulk.map((m) => ({ userId: owner.id, messageId: m.id })) });
    const extra = await text(member, 'one too many');
    const res = await star(owner, extra.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('1000');
    // Starring one that is already starred is still fine, and removing one frees a slot.
    expect((await star(owner, bulk[0].id.toString())).status).toBe(200);
    expect((await unstar(owner, bulk[0].id.toString())).status).toBe(200);
    expect((await star(owner, extra.id)).status).toBe(200);
  }, 60_000);
});
