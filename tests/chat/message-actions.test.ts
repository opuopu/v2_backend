import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `C70-${tag}-${name}`,
      fullName: `Act ${name}`,
      email: `c70-${tag}-${name}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });

let owner: U, admin: U, member: U, member2: U, outsider: U, sa: U;
let groupId: string, directId: string, otherGroupId: string;

const send = (as: U, body: string, extra: Record<string, unknown> = {}, id = groupId) =>
  request(app).post(`/api/v1/conversations/${id}/messages`).set(auth(as.id)).send({ clientId: cid(), body, ...extra });
const msg = async (as: U, body = 'hello', extra: Record<string, unknown> = {}, id = groupId) => {
  const res = await send(as, body, extra, id);
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const patch = (as: U, id: string, body: string, mentionIds: string[] = []) =>
  request(app).patch(`/api/v1/messages/${id}`).set(auth(as.id)).send({ body, mentionIds });
const del = (as: U, id: string) => request(app).delete(`/api/v1/messages/${id}`).set(auth(as.id));
const react = (as: U, id: string, emoji: string) =>
  request(app).put(`/api/v1/messages/${id}/reactions`).set(auth(as.id)).send({ emoji });
const unreact = (as: U, id: string, emoji: string) =>
  request(app).delete(`/api/v1/messages/${id}/reactions?emoji=${emoji}`).set(auth(as.id));
const pin = (as: U, id: string) => request(app).put(`/api/v1/messages/${id}/pin`).set(auth(as.id));
const history = async (as: U, id = groupId) =>
  (await request(app).get(`/api/v1/conversations/${id}/messages`).set(auth(as.id))).body.data.messages as any[];

beforeAll(async () => {
  [owner, admin, member, member2, outsider, sa] = await Promise.all([
    mk('owner'),
    mk('admin'),
    mk('member'),
    mk('member2'),
    mk('outsider'),
    mk('sa', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const make = async (name: string) =>
    (
      await prisma.conversation.create({
        data: {
          type: 'GROUP',
          name,
          createdById: owner.id,
          members: {
            create: [
              { userId: owner.id, role: 'OWNER' },
              { userId: admin.id, role: 'ADMIN' },
              { userId: member.id },
              { userId: member2.id },
            ],
          },
        },
      })
    ).id;
  groupId = await make('Actions');
  otherGroupId = await make('Other');
  directId = (
    await prisma.conversation.create({
      data: {
        type: 'DIRECT',
        directKey: `${tag}:direct`,
        createdById: owner.id,
        members: { create: [{ userId: owner.id }, { userId: member.id }] },
      },
    })
  ).id;
});

beforeEach(() => {
  state.sent.length = 0;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C70-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('replies', () => {
  it('quotes the original and shows "deleted" once it is gone', async () => {
    const original = await msg(member, 'the original');
    const reply = await send(owner, 'a reply', { replyToId: original.id });
    expect(reply.status).toBe(201);
    expect(reply.body.data.replyTo).toMatchObject({ id: original.id, body: 'the original', deleted: false });
    await del(member, original.id);
    const after = (await history(owner)).find((m) => m.id === reply.body.data.id);
    expect(after.replyTo).toMatchObject({ deleted: true, body: null });
  });

  it('refuses a reply to a message of another chat', async () => {
    const elsewhere = await msg(owner, 'elsewhere', {}, otherGroupId);
    expect((await send(member, 'nope', { replyToId: elsewhere.id })).status).toBe(400);
    expect((await send(member, 'nope', { replyToId: '99999999999' })).status).toBe(400);
  });
});

describe('mentions', () => {
  it('notifies the mentioned member, even in a muted chat, and not the sender', async () => {
    await prisma.conversationMember.updateMany({
      where: { conversationId: groupId, userId: member.id },
      data: { mutedUntil: new Date('9999-12-31') },
    });
    const m = await msg(owner, 'hey @member', { mentionIds: [member.id, owner.id] });
    const rows = await prisma.notification.findMany({ where: { type: 'CHAT_MENTION', payload: { path: ['messageId'], equals: m.id } } });
    expect(rows.map((r) => r.recipientId)).toEqual([member.id]);
    expect(rows[0].payload).toMatchObject({ conversationId: groupId, senderId: owner.id, preview: 'hey @member' });
    expect(state.sent.some((s) => s.event.type === 'notification' && s.users.includes(member.id))).toBe(true);
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: member.id }, data: { mutedUntil: null } });
  });

  it('refuses mentioning someone who is not in the chat', async () => {
    expect((await send(owner, 'hi', { mentionIds: [outsider.id] })).status).toBe(400);
  });

  it('notifies only newly added people when a message is edited', async () => {
    const m = await msg(owner, 'draft', { mentionIds: [member.id] });
    await patch(owner, m.id, 'draft @member @member2', [member.id, member2.id]);
    const rows = await prisma.notification.findMany({ where: { type: 'CHAT_MENTION', payload: { path: ['messageId'], equals: m.id } } });
    expect(rows.map((r) => r.recipientId).sort()).toEqual([member.id, member2.id].sort());
  });
});

describe('edit', () => {
  it('lets the author edit any time, keeps the old text and tells members', async () => {
    const m = await msg(member, 'first text');
    state.sent.length = 0;
    const res = await patch(member, m.id, 'second text');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ body: 'second text' });
    expect(res.body.data.editedAt).not.toBeNull();
    const edits = await prisma.messageEdit.findMany({ where: { messageId: BigInt(m.id) } });
    expect(edits.map((e) => e.body)).toEqual(['first text']);
    expect(state.sent.find((s) => s.event.action === 'edited')?.event.message.body).toBe('second text');
    await patch(member, m.id, 'third text');
    expect(await prisma.messageEdit.count({ where: { messageId: BigInt(m.id) } })).toBe(2);
  });

  it("refuses editing someone else's message, even for an Owner or Admin", async () => {
    const m = await msg(member, 'mine');
    expect((await patch(owner, m.id, 'x')).status).toBe(403);
    expect((await patch(admin, m.id, 'x')).status).toBe(403);
    expect((await patch(outsider, m.id, 'x')).status).toBe(404);
    expect((await patch(sa, m.id, 'x')).status).toBe(404);
  });

  it('refuses editing a deleted message and an empty text', async () => {
    const m = await msg(member, 'to delete');
    expect((await patch(member, m.id, '   ')).status).toBe(400);
    await del(member, m.id);
    expect((await patch(member, m.id, 'back')).status).toBe(409);
  });
});

describe('delete', () => {
  it('hides the text from readers and keeps the original in the restricted record', async () => {
    const m = await msg(member, 'secret words');
    const res = await del(member, m.id);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ deleted: true, body: null, deletedByAdmin: false });
    const seen = (await history(member2)).find((x) => x.id === m.id);
    expect(seen).toMatchObject({ deleted: true, body: null });
    expect(JSON.stringify(seen)).not.toContain('secret words');
    const row = await prisma.message.findUniqueOrThrow({ where: { id: BigInt(m.id) } });
    expect(row.body).toBeNull();
    expect((await prisma.messageEdit.findMany({ where: { messageId: row.id } })).map((e) => e.body)).toEqual(['secret words']);
    expect((await del(member, m.id)).status).toBe(200);
  });

  it("lets an Owner or Admin delete another member's message, marked as an admin delete", async () => {
    const a = await msg(member, 'by member');
    const resA = await del(admin, a.id);
    expect(resA.body.data).toMatchObject({ deleted: true, deletedByAdmin: true, deletedById: admin.id });
    const b = await msg(member2, 'by member2');
    expect((await del(owner, b.id)).status).toBe(200);
  });

  it("refuses a plain member deleting another's message, and outsiders", async () => {
    const m = await msg(owner, 'owner text');
    expect((await del(member, m.id)).status).toBe(403);
    expect((await del(outsider, m.id)).status).toBe(404);
    expect((await del(sa, m.id)).status).toBe(404);
    expect((await del(member, '123456789012')).status).toBe(404);
  });
});

describe('reactions', () => {
  it('adds, repeats safely, groups by emoji and removes', async () => {
    const m = await msg(owner, 'react to me');
    expect((await react(member, m.id, 'thumbs_up')).body.data.reactions).toEqual([{ emoji: 'thumbs_up', count: 1, userIds: [member.id] }]);
    await react(member, m.id, 'thumbs_up');
    await react(member2, m.id, 'thumbs_up');
    const two = await react(member, m.id, 'heart');
    expect(two.body.data.reactions).toEqual([
      { emoji: 'thumbs_up', count: 2, userIds: [member.id, member2.id] },
      { emoji: 'heart', count: 1, userIds: [member.id] },
    ]);
    expect(state.sent.some((s) => s.event.type === 'reaction' && s.event.active === true)).toBe(true);
    const gone = await unreact(member, m.id, 'thumbs_up');
    expect(gone.body.data.reactions.find((r: any) => r.emoji === 'thumbs_up')).toMatchObject({ count: 1, userIds: [member2.id] });
    expect((await history(owner)).find((x) => x.id === m.id).reactions).toHaveLength(2);
  });

  it('allows only the six reactions, members only, and not on deleted messages', async () => {
    const m = await msg(owner, 'only six');
    expect((await react(member, m.id, 'poop')).status).toBe(400);
    expect((await react(outsider, m.id, 'heart')).status).toBe(404);
    expect((await react(sa, m.id, 'heart')).status).toBe(404);
    await del(owner, m.id);
    expect((await react(member, m.id, 'heart')).status).toBe(409);
  });
});

describe('pins', () => {
  it('lets Owner and Admins pin and unpin, and lists the pins', async () => {
    const m = await msg(member, 'pin me');
    expect((await pin(member, m.id)).status).toBe(403);
    const pinned = await pin(admin, m.id);
    expect(pinned.status).toBe(200);
    expect(pinned.body.data.pinned).toBe(true);
    expect((await pin(owner, m.id)).status).toBe(200);
    const list = await request(app).get(`/api/v1/conversations/${groupId}/pins`).set(auth(member.id));
    expect(list.body.data.map((x: any) => x.id)).toContain(m.id);
    expect((await request(app).get(`/api/v1/conversations/${groupId}/pins`).set(auth(outsider.id))).status).toBe(404);
    const un = await request(app).delete(`/api/v1/messages/${m.id}/pin`).set(auth(owner.id));
    expect(un.body.data.pinned).toBe(false);
  });

  it('allows at most 10 pins per chat', async () => {
    const fresh = (
      await prisma.conversation.create({
        data: { type: 'GROUP', name: 'Pins', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }] } },
      })
    ).id;
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push((await msg(owner, `p${i}`, {}, fresh)).id);
    for (let i = 0; i < 10; i++) expect((await pin(owner, ids[i])).status).toBe(200);
    expect((await pin(owner, ids[10])).status).toBe(409);
    await request(app).delete(`/api/v1/messages/${ids[0]}/pin`).set(auth(owner.id));
    expect((await pin(owner, ids[10])).status).toBe(200);
  });

  it('drops the pin when the message is deleted, refuses pinning in an old one-to-one chat', async () => {
    const m = await msg(owner, 'to be pinned and deleted');
    await pin(owner, m.id);
    await del(owner, m.id);
    expect(await prisma.messagePin.count({ where: { messageId: BigInt(m.id) } })).toBe(0);
    expect((await pin(owner, m.id)).status).toBe(409);
    // ADR 0030: the old one-to-one chat is gone, so its message answers 404 (was 403).
    const d = await prisma.message.create({ data: { conversationId: directId, senderId: owner.id, clientId: `d-${tag}`, body: 'direct text' }, select: { id: true } });
    expect((await pin(owner, d.id.toString())).status).toBe(404);
  });
});
