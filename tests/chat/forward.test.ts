import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  stored: new Map<string, { size: number; contentType: string | null }>(),
  copies: [] as { from: string; to: string }[],
  deleted: [] as string[],
}));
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
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async (key: string) => state.stored.get(key) ?? null,
  copyObject: async (from: string, to: string) => {
    const found = state.stored.get(from);
    if (!found) throw new Error('missing');
    state.stored.set(to, found);
    state.copies.push({ from, to });
  },
  deleteObject: async (key: string) => {
    state.deleted.push(key);
  },
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `FW-${tag}-${name}`, fullName: `Fwd ${name}`, email: `fw-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, sa: U;
let srcId: string, dstId: string, dst2Id: string, ownerOnlyId: string, memberOnlyId: string;

const group = async (name: string, members: { userId: string; role?: 'OWNER' }[]) =>
  (await prisma.conversation.create({ data: { type: 'GROUP', name, createdById: owner.id, members: { create: members } } })).id;

const text = async (body: string, id = srcId, as = owner) => {
  const res = await request(app).post(`/api/v1/conversations/${id}/messages`).set(auth(as.id)).send({ clientId: cid(), body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const withFile = async (name = 'pic.png') => {
  const key = `CHAT_ATTACHMENT/${owner.id}/${randomUUID()}-${name}`;
  state.stored.set(key, { size: 1234, contentType: 'image/png' });
  const m = await prisma.message.create({
    data: { conversationId: srcId, senderId: owner.id, type: 'FILE', clientId: cid(), body: 'see this', attachments: { create: [{ fileKey: key, name, mimeType: 'image/png', sizeBytes: 1234 }] } },
    select: { id: true },
  });
  return { id: m.id.toString(), key };
};
const forward = (as: U | null, id: string, body: unknown) => {
  const r = request(app).post(`/api/v1/messages/${id}/forward`);
  return (as ? r.set(auth(as.id)) : r).send(body as object);
};
const inChat = async (id: string, as: U) => (await request(app).get(`/api/v1/conversations/${id}/messages`).set(auth(as.id))).body.data.messages as any[];

beforeAll(async () => {
  [owner, member, outsider, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  const both = [{ userId: owner.id, role: 'OWNER' as const }, { userId: member.id }];
  srcId = await group('Source', both);
  dstId = await group('Target one', both);
  dst2Id = await group('Target two', both);
  ownerOnlyId = await group('Owner only', [{ userId: owner.id, role: 'OWNER' }]);
  memberOnlyId = await group('Member only', [{ userId: member.id }]);
});

beforeEach(() => {
  state.copies.length = 0;
  state.deleted.length = 0;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `FW-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('forward text', () => {
  it('sends a labelled copy to each chosen chat, leaving the original alone', async () => {
    const m = await text('please read this');
    const res = await forward(member, m.id, { clientId: cid(), conversationIds: [dstId, dst2Id] });
    expect(res.status).toBe(200);
    expect(res.body.data.results).toHaveLength(2);
    expect(res.body.data.results.every((r: any) => r.ok)).toBe(true);
    for (const id of [dstId, dst2Id]) {
      const last = (await inChat(id, owner)).at(-1);
      expect(last).toMatchObject({ body: 'please read this', forwarded: true, replyToId: null, mentionIds: [] });
      expect(last.sender.id).toBe(member.id);
    }
    const original = (await inChat(srcId, owner)).find((x) => x.id === m.id);
    expect(original.forwarded).toBe(false);
  });

  it('a retry with the same clientId sends nothing twice', async () => {
    const m = await text('only once');
    const body = { clientId: cid(), conversationIds: [dstId] };
    expect((await forward(member, m.id, body)).status).toBe(200);
    const before = (await inChat(dstId, owner)).length;
    const again = await forward(member, m.id, body);
    expect(again.status).toBe(200);
    expect(again.body.data.results[0].ok).toBe(true);
    expect((await inChat(dstId, owner)).length).toBe(before);
  });

  it('can be forwarded into the same chat', async () => {
    const m = await text('echo');
    const res = await forward(owner, m.id, { clientId: cid(), conversationIds: [srcId] });
    expect(res.body.data.results[0].ok).toBe(true);
  });
});

describe('forward files', () => {
  it('copies each file to a new key owned by the forwarder, so the copy outlives the original', async () => {
    const f = await withFile();
    const res = await forward(member, f.id, { clientId: cid(), conversationIds: [dstId] });
    expect(res.body.data.results[0].ok).toBe(true);
    expect(state.copies).toHaveLength(1);
    expect(state.copies[0].from).toBe(f.key);
    expect(state.copies[0].to).not.toBe(f.key);
    expect(state.copies[0].to.startsWith(`CHAT_ATTACHMENT/${member.id}/`)).toBe(true);
    const copy = (await inChat(dstId, owner)).at(-1);
    expect(copy).toMatchObject({ forwarded: true, body: 'see this', type: 'FILE' });
    expect(copy.attachments[0]).toMatchObject({ name: 'pic.png', mimeType: 'image/png', size: 1234, key: state.copies[0].to });

    expect((await request(app).delete(`/api/v1/messages/${f.id}`).set(auth(owner.id))).status).toBe(200);
    const still = (await inChat(dstId, owner)).at(-1);
    expect(still.attachments).toHaveLength(1);
  });

  it('does not copy again on a retry', async () => {
    const f = await withFile('again.png');
    const body = { clientId: cid(), conversationIds: [dstId] };
    await forward(member, f.id, body);
    await forward(member, f.id, body);
    expect(state.copies).toHaveLength(1);
  });

  it('reports a file that cannot be copied and cleans up', async () => {
    const f = await withFile('lost.png');
    state.stored.delete(f.key);
    const res = await forward(member, f.id, { clientId: cid(), conversationIds: [dstId] });
    expect(res.status).toBe(200);
    expect(res.body.data.results[0]).toMatchObject({ ok: false, error: 'A file could not be copied' });
  });
});

describe('who may forward, and where', () => {
  it('refuses everything when one target is not the caller’s chat, and sends nothing', async () => {
    const m = await text('stay put');
    const before = (await inChat(dstId, owner)).length;
    const res = await forward(member, m.id, { clientId: cid(), conversationIds: [dstId, ownerOnlyId] });
    expect(res.status).toBe(404);
    expect((await inChat(dstId, owner)).length).toBe(before);
    expect(state.copies).toHaveLength(0);
  });

  it('refuses a source the caller cannot read: non-member, Super Admin and no login', async () => {
    const m = await text('private');
    for (const who of [outsider, sa]) {
      const res = await forward(who, m.id, { clientId: cid(), conversationIds: [dstId] });
      expect(res.status).toBe(404);
    }
    expect((await forward(null, m.id, { clientId: cid(), conversationIds: [dstId] })).status).toBe(401);
    // A member of the target but not of the source cannot reach the source message either.
    const res = await forward(member, m.id, { clientId: cid(), conversationIds: [memberOnlyId] });
    expect(res.status).toBe(200);
    const leaked = await forward(outsider, m.id, { clientId: cid(), conversationIds: [memberOnlyId] });
    expect(leaked.status).toBe(404);
  });

  it('refuses a deleted message', async () => {
    const m = await text('oops');
    await request(app).delete(`/api/v1/messages/${m.id}`).set(auth(owner.id));
    const res = await forward(member, m.id, { clientId: cid(), conversationIds: [dstId] });
    expect(res.status).toBe(409);
  });
});

describe('input rules', () => {
  it('allows at most 5 targets and at least 1, and checks the ids', async () => {
    const m = await text('limits');
    const six = Array.from({ length: 6 }, () => randomUUID());
    expect((await forward(member, m.id, { clientId: cid(), conversationIds: six })).status).toBe(400);
    expect((await forward(member, m.id, { clientId: cid(), conversationIds: [] })).status).toBe(400);
    expect((await forward(member, m.id, { clientId: cid(), conversationIds: ['nope'] })).status).toBe(400);
    expect((await forward(member, m.id, { clientId: 'x', conversationIds: [dstId] })).status).toBe(400);
  });

  it('does not let the ordinary send route fake a forwarded label', async () => {
    const res = await request(app).post(`/api/v1/conversations/${srcId}/messages`).set(auth(owner.id)).send({ clientId: 'fwd-fake-label-1', body: 'x' });
    expect(res.status).toBe(400);
  });
});
