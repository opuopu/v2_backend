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
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `PN-${tag}-${name}`, fullName: `Pin ${name}`, email: `pn-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, removed: U, sa: U;
let g: string[] = [];
let outsiderGroup: string;

const pin = (as: U | null, id: string) => {
  const r = request(app).put(`/api/v1/conversations/${id}/pin`);
  return as ? r.set(auth(as.id)) : r;
};
const unpin = (as: U, id: string) => request(app).delete(`/api/v1/conversations/${id}/pin`).set(auth(as.id));
const order = async (as: U, archived = false) => {
  const res = await request(app).get(`/api/v1/conversations?limit=100&archived=${archived}`).set(auth(as.id));
  return (res.body.data as { id: string; name: string; pinnedAt: string | null }[]).filter((c) => c.name?.startsWith(`PG-${tag}`));
};
const unpinAll = () => prisma.conversationMember.updateMany({ where: { userId: { in: [owner.id, member.id] } }, data: { pinnedAt: null } });

beforeAll(async () => {
  [owner, member, outsider, removed, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('removed'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  // Created one after another, so with no messages the newest is listed first.
  for (let i = 1; i <= 5; i++) {
    g.push(
      (
        await prisma.conversation.create({
          data: { type: 'GROUP', name: `PG-${tag}-${i}`, createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }, ...(i === 1 ? [{ userId: removed.id }] : [])] } },
        })
      ).id,
    );
    await new Promise((r) => setTimeout(r, 15));
  }
  outsiderGroup = (await prisma.conversation.create({ data: { type: 'GROUP', name: `PG-${tag}-x`, createdById: outsider.id, members: { create: [{ userId: outsider.id, role: 'OWNER' }] } } })).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `PN-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  const owned = (await prisma.conversation.findMany({ where: { createdById: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: owned } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: owned } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('pin a chat', () => {
  it('puts pinned chats first, earliest pin on top, and only in the caller’s own list', async () => {
    expect((await order(owner)).map((c) => c.id)).toEqual([g[4], g[3], g[2], g[1], g[0]]);
    expect((await pin(owner, g[0])).status).toBe(200);
    await new Promise((r) => setTimeout(r, 15));
    const second = await pin(owner, g[1]);
    expect(second.status).toBe(200);
    expect(second.body.data.pinnedAt).not.toBeNull();
    const mine = await order(owner);
    expect(mine.map((c) => c.id)).toEqual([g[0], g[1], g[4], g[3], g[2]]);
    expect(mine[0].pinnedAt).not.toBeNull();
    expect(mine[2].pinnedAt).toBeNull();
    // The other member's list is unchanged.
    expect((await order(member)).map((c) => c.id)).toEqual([g[4], g[3], g[2], g[1], g[0]]);
  });

  it('pinning twice changes nothing, and unpinning puts the chat back in order', async () => {
    const before = (await order(owner)).find((c) => c.id === g[0])!.pinnedAt;
    expect((await pin(owner, g[0])).status).toBe(200);
    expect((await order(owner)).find((c) => c.id === g[0])!.pinnedAt).toBe(before);
    expect((await unpin(owner, g[0])).status).toBe(200);
    expect((await unpin(owner, g[0])).status).toBe(200);
    expect((await order(owner)).map((c) => c.id)).toEqual([g[1], g[4], g[3], g[2], g[0]]);
  });

  it('allows 3 pins, refuses the 4th, and a freed slot works again', async () => {
    await unpinAll();
    for (const i of [0, 1, 2]) expect((await pin(owner, g[i])).status).toBe(200);
    const fourth = await pin(owner, g[3]);
    expect(fourth.status).toBe(409);
    expect(fourth.body.message).toContain('up to 3');
    expect((await unpin(owner, g[1])).status).toBe(200);
    expect((await pin(owner, g[3])).status).toBe(200);
    // The limit is per person.
    for (const i of [0, 1, 2]) expect((await pin(member, g[i])).status).toBe(200);
  });

  it('holds the limit when pins arrive at the same moment', async () => {
    await unpinAll();
    const results = await Promise.all(g.map((id) => pin(owner, id)));
    // The messages are printed on failure, so a lost pin that is not a 409 shows why.
    const seen = JSON.stringify(results.map((r) => [r.status, r.body.message]));
    expect(results.map((r) => r.status).sort(), seen).toEqual([200, 200, 200, 409, 409]);
    expect(await prisma.conversationMember.count({ where: { userId: owner.id, pinnedAt: { not: null } } })).toBe(3);
  });

  it('refuses to pin an archived chat, and the archived list ignores pins', async () => {
    await unpinAll();
    await prisma.conversation.updateMany({ where: { id: { in: [g[3], g[4]] } }, data: { isArchived: true } });
    expect((await pin(owner, g[3])).status).toBe(409);
    await prisma.conversationMember.updateMany({ where: { userId: owner.id, conversationId: g[4] }, data: { pinnedAt: new Date() } });
    const archived = await order(owner, true);
    expect(archived.map((c) => c.id)).toEqual([g[4], g[3]]);
    // An archived chat's old pin does not use up a slot.
    for (const i of [0, 1, 2]) expect((await pin(owner, g[i])).status).toBe(200);
    await prisma.conversation.updateMany({ where: { id: { in: [g[3], g[4]] } }, data: { isArchived: false } });
  });

  it('clears the pin when a person is removed and added back', async () => {
    await unpinAll();
    expect((await pin(member, g[2])).status).toBe(200);
    expect((await request(app).delete(`/api/v1/conversations/${g[2]}/members/${member.id}`).set(auth(owner.id))).status).toBe(200);
    expect((await request(app).post(`/api/v1/conversations/${g[2]}/members`).set(auth(owner.id)).send({ userIds: [member.id] })).status).toBe(200);
    expect((await order(member)).find((c) => c.id === g[2])!.pinnedAt).toBeNull();
  });

  it('refuses a non-member, a removed member, the Super Admin and no login', async () => {
    await prisma.conversationMember.updateMany({ where: { conversationId: g[0], userId: removed.id }, data: { leftAt: new Date() } });
    for (const who of [outsider, removed, sa]) {
      expect((await pin(who, g[0])).status).toBe(404);
      expect((await unpin(who, g[0])).status).toBe(404);
    }
    expect((await pin(owner, outsiderGroup)).status).toBe(404);
    expect((await pin(null, g[0])).status).toBe(401);
    expect((await pin(owner, 'not-an-id')).status).toBe(404);
    expect(await prisma.conversationMember.count({ where: { conversationId: g[0], userId: { in: [outsider.id, removed.id, sa.id] }, pinnedAt: { not: null } } })).toBe(0);
  });
});
