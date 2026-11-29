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
    data: {
      employeeId: `EH-${tag}-${name}`,
      fullName: `Hist ${name}`,
      email: `eh-${tag}-${name}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, removed: U, sa: U;
let groupId: string;

const send = async (as: U, body: string) => {
  const res = await request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(as.id)).send({ clientId: cid(), body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const edit = (as: U, id: string, body: string) => request(app).patch(`/api/v1/messages/${id}`).set(auth(as.id)).send({ body, mentionIds: [] });
const del = (as: U, id: string) => request(app).delete(`/api/v1/messages/${id}`).set(auth(as.id));
const edits = (as: U | null, id: string) => {
  const r = request(app).get(`/api/v1/messages/${id}/edits`);
  return as ? r.set(auth(as.id)) : r;
};

beforeAll(async () => {
  [owner, member, outsider, removed, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('removed'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  groupId = (
    await prisma.conversation.create({
      data: {
        type: 'GROUP',
        name: 'History',
        createdById: owner.id,
        members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }, { userId: removed.id }] },
      },
    })
  ).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `EH-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('edit history', () => {
  it('lists every version, newest first, for any member', async () => {
    const m = await send(owner, 'one');
    expect((await edit(owner, m.id, 'two')).status).toBe(200);
    expect((await edit(owner, m.id, 'three')).status).toBe(200);
    const res = await edits(member, m.id);
    expect(res.status).toBe(200);
    const v = res.body.data.versions as { body: string; at: string; current: boolean }[];
    expect(v.map((x) => x.body)).toEqual(['three', 'two', 'one']);
    expect(v.map((x) => x.current)).toEqual([true, false, false]);
    expect(new Date(v[0].at).getTime()).toBeGreaterThanOrEqual(new Date(v[1].at).getTime());
    expect(new Date(v[1].at).getTime()).toBeGreaterThanOrEqual(new Date(v[2].at).getTime());
  });

  it('is empty for a message that was never edited', async () => {
    const m = await send(owner, 'untouched');
    const res = await edits(member, m.id);
    expect(res.status).toBe(200);
    expect(res.body.data.versions).toEqual([]);
  });

  it('shows no history for a deleted message', async () => {
    const m = await send(owner, 'before');
    await edit(owner, m.id, 'after');
    expect((await del(owner, m.id)).status).toBe(200);
    const res = await edits(member, m.id);
    expect(res.status).toBe(200);
    expect(res.body.data.versions).toEqual([]);
  });

  it('refuses a non-member, a removed member, the Super Admin and a stranger with no login', async () => {
    const m = await send(owner, 'secret v1');
    await edit(owner, m.id, 'secret v2');
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: removed.id }, data: { leftAt: new Date() } });
    for (const who of [outsider, removed, sa]) {
      const res = await edits(who, m.id);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('secret');
    }
    expect((await edits(null, m.id)).status).toBe(401);
  });

  it('answers 404 for an id that is not a message', async () => {
    expect((await edits(member, 'abc')).status).toBe(404);
    expect((await edits(member, '999999999999')).status).toBe(404);
  });
});
