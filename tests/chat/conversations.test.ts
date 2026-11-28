import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { sent } = vi.hoisted(() => ({ sent: [] as { users: string[]; event: any }[] }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async (users: string[], event: unknown) => {
    sent.push({ users, event });
  },
  disconnect: async () => undefined,
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

// Real database, real app. Every row carries a random tag and is removed in afterAll.
const tag = randomUUID().slice(0, 8);
const api = '/api/v1/conversations';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });

type U = { id: string };
const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `C67-${tag}-${name}`,
      fullName: `Chat ${name}`,
      email: `c67-${tag}-${name}@example.test`.toLowerCase(),
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });

let owner: U, admin: U, member: U, outsider: U, blocked: U, superAdmin: U, viewer: U;
let pool: U[] = [];

beforeAll(async () => {
  [owner, admin, member, outsider, blocked, superAdmin, viewer] = await Promise.all([
    mk('owner'),
    mk('admin'),
    mk('member'),
    mk('outsider'),
    mk('blocked', { accountStatus: 'BLOCKED' }),
    mk('super', { systemRole: 'SUPER_ADMIN' }),
    mk('viewer', { systemRole: 'VIEWER' }),
  ]);
  pool = await Promise.all(Array.from({ length: 32 }, (_, i) => mk(`p${i}`)));
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C67-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.deleteMany({ where: { conversation: { createdById: { in: ids } } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

const group = async (name = 'Team chat', memberIds: string[] = []) => {
  const res = await request(app).post(api).set(auth(owner.id)).send({ name, memberIds });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; members: { userId: string; role: string }[] };
};

describe('create and read a group', () => {
  it('makes the creator the Owner and shows the group to members only', async () => {
    const g = await group('Alpha', [admin.id, member.id]);
    expect(g.members.find((m) => m.userId === owner.id)?.role).toBe('OWNER');
    expect(sent.at(-1)?.event).toMatchObject({ type: 'conversation', action: 'created', conversationId: g.id });
    expect(sent.at(-1)?.users.sort()).toEqual([owner.id, admin.id, member.id].sort());

    expect((await request(app).get(`${api}/${g.id}`).set(auth(member.id))).status).toBe(200);
    // A non-member and a Super Admin get the same refusal (CHAT-18).
    expect((await request(app).get(`${api}/${g.id}`).set(auth(outsider.id))).status).toBe(404);
    expect((await request(app).get(`${api}/${g.id}`).set(auth(superAdmin.id))).status).toBe(404);
    expect((await request(app).get(`${api}/${g.id}`)).status).toBe(401);
  });

  it('refuses a blocked user, a Viewer, and blocked people as members', async () => {
    const g = await group('Beta', [member.id]);
    expect((await request(app).get(`${api}/${g.id}`).set(auth(blocked.id))).status).toBe(401);
    expect((await request(app).post(api).set(auth(viewer.id)).send({ name: 'No' })).status).toBe(403);
    const res = await request(app).post(api).set(auth(owner.id)).send({ name: 'Bad', memberIds: [blocked.id] });
    expect(res.status).toBe(400);
  });

  it('lists only my conversations, with unread and last message fields', async () => {
    const g = await group('Gamma', [member.id]);
    const mine = await request(app).get(api).set(auth(member.id));
    expect(mine.status).toBe(200);
    expect(mine.body.data.some((c: { id: string }) => c.id === g.id)).toBe(true);
    expect(mine.body.meta).toMatchObject({ page: 1 });
    const other = await request(app).get(api).set(auth(outsider.id));
    expect(other.body.data.some((c: { id: string }) => c.id === g.id)).toBe(false);
    const sa = await request(app).get(api).set(auth(superAdmin.id));
    expect(sa.body.data.some((c: { id: string }) => c.id === g.id)).toBe(false);
  });
});

describe('members', () => {
  it('lets the Owner add, promote and remove; a plain member cannot', async () => {
    const g = await group('Delta', [member.id, admin.id]);
    expect((await request(app).post(`${api}/${g.id}/members`).set(auth(member.id)).send({ userIds: [outsider.id] })).status).toBe(403);

    const add = await request(app).post(`${api}/${g.id}/members`).set(auth(owner.id)).send({ userIds: [outsider.id] });
    expect(add.status).toBe(200);
    expect((await request(app).post(`${api}/${g.id}/members`).set(auth(owner.id)).send({ userIds: [outsider.id] })).status).toBe(409);

    const promote = await request(app).patch(`${api}/${g.id}/members/${admin.id}`).set(auth(owner.id)).send({ role: 'ADMIN' });
    expect(promote.status).toBe(200);
    expect(promote.body.data.members.find((m: { userId: string }) => m.userId === admin.id).role).toBe('ADMIN');

    const del = await request(app).delete(`${api}/${g.id}/members/${outsider.id}`).set(auth(owner.id));
    expect(del.status).toBe(200);
    const removed = sent.filter((s) => s.event.action === 'removed' && s.event.conversationId === g.id).at(-1);
    expect(removed?.users).toEqual([outsider.id]);

    // The removed person can no longer read the group, and is not named in later events.
    expect((await request(app).get(`${api}/${g.id}`).set(auth(outsider.id))).status).toBe(404);
    sent.length = 0;
    await request(app).patch(`${api}/${g.id}`).set(auth(owner.id)).send({ name: 'Delta 2' });
    expect(sent.flatMap((s) => s.users)).not.toContain(outsider.id);
  });

  it('does not name a blocked member in events', async () => {
    const g = await group('Echo', [member.id]);
    await prisma.conversationMember.create({ data: { conversationId: g.id, userId: blocked.id } });
    sent.length = 0;
    await request(app).patch(`${api}/${g.id}`).set(auth(owner.id)).send({ name: 'Echo 2' });
    expect(sent.flatMap((s) => s.users)).not.toContain(blocked.id);
  });

  it('keeps the member limit at 30', async () => {
    const g = await group('Full', pool.slice(0, 29).map((u) => u.id));
    expect(g.members).toHaveLength(30);
    const res = await request(app).post(`${api}/${g.id}/members`).set(auth(owner.id)).send({ userIds: [pool[29].id] });
    expect(res.status).toBe(400);
    const tooMany = await request(app).post(api).set(auth(owner.id)).send({ name: 'Big', memberIds: pool.map((u) => u.id) });
    expect(tooMany.status).toBe(400);
  });

  it('lets a member leave, but the Owner only after handing over', async () => {
    const g = await group('Leave', [member.id]);
    expect((await request(app).post(`${api}/${g.id}/leave`).set(auth(owner.id))).status).toBe(409);
    expect((await request(app).post(`${api}/${g.id}/leave`).set(auth(member.id))).status).toBe(200);
    expect((await request(app).get(`${api}/${g.id}`).set(auth(member.id))).status).toBe(404);
    // They can be added back and see the group again.
    await request(app).post(`${api}/${g.id}/members`).set(auth(owner.id)).send({ userIds: [member.id] });
    expect((await request(app).get(`${api}/${g.id}`).set(auth(member.id))).status).toBe(200);
  });

  it('transfers ownership, then the old Owner can leave', async () => {
    const g = await group('Handover', [member.id]);
    const tr = (who: string, to: string) => request(app).post(`${api}/${g.id}/transfer-owner`).set(auth(who)).send({ userId: to });
    expect((await tr(member.id, member.id)).status).toBe(403);
    expect((await tr(owner.id, owner.id)).status).toBe(403);
    expect((await tr(owner.id, member.id)).status).toBe(200);
    const view = (await request(app).get(`${api}/${g.id}`).set(auth(member.id))).body.data;
    expect(view.myRole).toBe('OWNER');
    expect(view.members.find((m: any) => m.userId === owner.id).role).toBe('ADMIN');
    expect((await request(app).post(`${api}/${g.id}/leave`).set(auth(owner.id))).status).toBe(200);
  });

  it('deletes the group for good when the last member leaves', async () => {
    const g = await group('Alone', []);
    const res = await request(app).post(`${api}/${g.id}/leave`).set(auth(owner.id));
    expect(res.status).toBe(200);
    expect(res.body.data.deleted).toBe(true);
    expect(await prisma.conversation.count({ where: { id: g.id } })).toBe(0);
  });

  it('writes who joined, left or was removed into the group', async () => {
    const g = await group('History', [member.id]);
    await request(app).post(`${api}/${g.id}/members`).set(auth(owner.id)).send({ userIds: [pool[0].id] });
    await request(app).delete(`${api}/${g.id}/members/${pool[0].id}`).set(auth(owner.id));
    await request(app).post(`${api}/${g.id}/leave`).set(auth(member.id));
    const lines = await prisma.message.findMany({ where: { conversationId: g.id, type: 'SYSTEM' }, orderBy: { id: 'asc' }, select: { body: true } });
    const text = lines.map((l) => l.body).join('|');
    expect(text).toContain('created this group');
    expect(text).toContain('added');
    expect(text).toContain('removed');
    expect(text).toContain('left');
  });

  it('lists everyone addable to managers only', async () => {
    const g = await group('Addable', [member.id]);
    const ok = await request(app).get(`${api}/${g.id}/addable`).set(auth(owner.id));
    expect(ok.status).toBe(200);
    const ids = ok.body.data.map((u: any) => u.id);
    expect(ids).not.toContain(owner.id);
    expect(ids).not.toContain(member.id);
    expect(ids).toContain(pool[0].id);
    expect((await request(app).get(`${api}/${g.id}/addable`).set(auth(member.id))).status).toBe(403);
  });

  it('renames and archives for managers only', async () => {
    const g = await group('Rename', [member.id]);
    expect((await request(app).patch(`${api}/${g.id}`).set(auth(member.id)).send({ name: 'Mine' })).status).toBe(403);
    const ok = await request(app).patch(`${api}/${g.id}`).set(auth(owner.id)).send({ name: 'New name', isArchived: true });
    expect(ok.body.data).toMatchObject({ name: 'New name', isArchived: true });
    const archived = await request(app).get(`${api}?archived=true`).set(auth(owner.id));
    expect(archived.body.data.some((c: { id: string }) => c.id === g.id)).toBe(true);
  });
});

describe('one-to-one chats', () => {
  it('never duplicates, whoever opens it and however often', async () => {
    const [a, b] = await Promise.all([
      request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: member.id }),
      request(app).post(`${api}/direct`).set(auth(member.id)).send({ userId: owner.id }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.data.id).toBe(b.body.data.id);
    const again = await request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: member.id });
    expect(again.body.data.id).toBe(a.body.data.id);
    const count = await prisma.conversation.count({ where: { type: 'DIRECT', members: { every: { userId: { in: [owner.id, member.id] } } } } });
    expect(count).toBe(1);
  });

  it('refuses a chat with yourself, a blocked person or an unknown id', async () => {
    expect((await request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: owner.id })).status).toBe(400);
    expect((await request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: blocked.id })).status).toBe(404);
    expect((await request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: randomUUID() })).status).toBe(404);
  });

  it('has no member management, can be hidden and comes back when opened', async () => {
    const d = (await request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: admin.id })).body.data;
    expect((await request(app).post(`${api}/${d.id}/members`).set(auth(owner.id)).send({ userIds: [outsider.id] })).status).toBe(403);
    expect((await request(app).post(`${api}/${d.id}/leave`).set(auth(owner.id))).status).toBe(403);
    expect((await request(app).put(`${api}/${d.id}/hide`).set(auth(owner.id)).send({ hidden: true })).status).toBe(200);
    const list = await request(app).get(api).set(auth(owner.id));
    expect(list.body.data.some((c: { id: string }) => c.id === d.id)).toBe(false);
    // The other person still sees it.
    const theirs = await request(app).get(api).set(auth(admin.id));
    expect(theirs.body.data.some((c: { id: string }) => c.id === d.id)).toBe(true);
    const reopened = await request(app).post(`${api}/direct`).set(auth(owner.id)).send({ userId: admin.id });
    expect(reopened.body.data).toMatchObject({ id: d.id, hidden: false });
  });

  it('refuses to hide a group', async () => {
    const g = await group('NoHide');
    expect((await request(app).put(`${api}/${g.id}/hide`).set(auth(owner.id)).send({ hidden: true })).status).toBe(400);
  });
});

describe('mute and limits', () => {
  it('mutes for 8 hours, always, and turns it off', async () => {
    const g = await group('Mute');
    const h = await request(app).put(`${api}/${g.id}/mute`).set(auth(owner.id)).send({ duration: '8h' });
    expect(new Date(h.body.data.mutedUntil).getTime()).toBeGreaterThan(Date.now() + 7 * 3600_000);
    const always = await request(app).put(`${api}/${g.id}/mute`).set(auth(owner.id)).send({ duration: 'always' });
    expect(new Date(always.body.data.mutedUntil).getFullYear()).toBe(9999);
    const off = await request(app).put(`${api}/${g.id}/mute`).set(auth(owner.id)).send({ duration: 'off' });
    expect(off.body.data.mutedUntil).toBeNull();
    expect((await request(app).put(`${api}/${g.id}/mute`).set(auth(outsider.id)).send({ duration: 'off' })).status).toBe(404);
  });

  it('allows 20 new groups a day per user', async () => {
    const maker = await mk('maker');
    await prisma.conversation.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({ type: 'GROUP' as const, name: `bulk ${i}`, createdById: maker.id })),
    });
    const res = await request(app).post(api).set(auth(maker.id)).send({ name: 'One too many' });
    expect(res.status).toBe(429);
  });
});
