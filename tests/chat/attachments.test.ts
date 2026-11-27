import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  stored: new Map<string, { size: number; contentType: string | null }>(),
  deleted: [] as string[],
}));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async () => undefined,
  broadcastStrict: async () => undefined,
  onlineUsers: async () => [],
  disconnect: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async (key: string) => state.stored.get(key) ?? null,
  deleteObject: async (key: string) => {
    state.deleted.push(key);
  },
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { chatCleanup } from '../../src/modules/Message/message.job';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `C71-${tag}-${name}`, fullName: `File ${name}`, email: `c71-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let alice: U, bob: U, outsider: U, sa: U;
let groupId: string;

const upload = (owner: U, name = 'photo.png', size = 1234, contentType = 'image/png', purpose = 'CHAT_ATTACHMENT') => {
  const key = `${purpose}/${owner.id}/${randomUUID()}-${name}`;
  state.stored.set(key, { size, contentType });
  return { key, name, mimeType: contentType, size };
};
const send = (as: U, payload: Record<string, unknown>) =>
  request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(as.id)).send({ clientId: cid(), ...payload });
const download = (as: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));

beforeAll(async () => {
  [alice, bob, outsider, sa] = await Promise.all([mk('alice'), mk('bob'), mk('outsider'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  groupId = (
    await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Files', createdById: alice.id, members: { create: [{ userId: alice.id, role: 'OWNER' }, { userId: bob.id }] } },
    })
  ).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `C71-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('attach', () => {
  it('sends a file with a caption, or a file alone', async () => {
    const f = upload(alice);
    const res = await send(alice, { body: 'the photo', attachments: [f] });
    expect(res.status).toBe(201);
    expect(res.body.data.type).toBe('FILE');
    expect(res.body.data.attachments).toEqual([expect.objectContaining({ key: f.key, name: 'photo.png', mimeType: 'image/png', size: 1234 })]);
    const alone = await send(alice, { attachments: [upload(alice, 'doc.pdf', 99, 'application/pdf')] });
    expect(alone.status).toBe(201);
    expect(alone.body.data.body).toBeNull();
    const listed = await request(app).get(`/api/v1/conversations/${groupId}/messages`).set(auth(bob.id));
    expect(listed.body.data.messages.some((m: any) => m.attachments.length === 1)).toBe(true);
  });

  it('needs a text or a file', async () => {
    expect((await send(alice, {})).status).toBe(400);
    expect((await send(alice, { attachments: [] })).status).toBe(400);
  });

  it("refuses another person's upload, another purpose, a bad type and a bad size", async () => {
    expect((await send(alice, { attachments: [upload(bob)] })).status).toBe(400);
    expect((await send(alice, { attachments: [upload(alice, 'a.png', 10, 'image/png', 'AVATAR')] })).status).toBe(400);
    expect((await send(alice, { attachments: [upload(alice, 'a.exe', 10, 'application/x-msdownload')] })).status).toBe(400);
    expect((await send(alice, { attachments: [{ ...upload(alice), size: 26 * 1024 * 1024 }] })).status).toBe(400);
    const wrong = upload(alice);
    expect((await send(alice, { attachments: [{ ...wrong, size: wrong.size + 1 }] })).status).toBe(400);
    const typeMismatch = upload(alice, 'x.png', 10, 'image/png');
    expect((await send(alice, { attachments: [{ ...typeMismatch, mimeType: 'application/pdf' }] })).status).toBe(400);
  });

  it('refuses a file that was never uploaded, a key twice, and a file sent before', async () => {
    const ghost = upload(alice);
    state.stored.delete(ghost.key);
    expect((await send(alice, { attachments: [ghost] })).status).toBe(400);
    const dup = upload(alice);
    expect((await send(alice, { attachments: [dup, dup] })).status).toBe(400);
    const once = upload(alice);
    expect((await send(alice, { attachments: [once] })).status).toBe(201);
    expect((await send(alice, { attachments: [once] })).status).toBe(409);
  });

  it('allows at most 10 files', async () => {
    const files = Array.from({ length: 11 }, () => upload(alice));
    expect((await send(alice, { attachments: files })).status).toBe(400);
  });

  it('refuses attaching in a chat you are not in', async () => {
    expect((await send(outsider, { attachments: [upload(outsider)] })).status).toBe(404);
    expect((await send(sa, { attachments: [upload(sa)] })).status).toBe(404);
  });
});

describe('download links', () => {
  it('go to the uploader before sending, then to members only', async () => {
    const f = upload(alice, 'secret.pdf', 50, 'application/pdf');
    expect((await download(alice, f.key)).status).toBe(200);
    expect((await download(bob, f.key)).status).toBe(403);

    await send(alice, { attachments: [f] });
    const ok = await download(bob, f.key);
    expect(ok.status).toBe(200);
    expect(ok.body.data.url).toContain(f.key);
    expect((await download(outsider, f.key)).status).toBe(403);
    expect((await download(sa, f.key)).status).toBe(403);
  });

  it('stop working for members once the message is deleted', async () => {
    const f = upload(alice);
    const sent = await send(alice, { attachments: [f] });
    expect((await download(bob, f.key)).status).toBe(200);
    await request(app).delete(`/api/v1/messages/${sent.body.data.id}`).set(auth(alice.id));
    expect((await download(bob, f.key)).status).toBe(403);
    const gone = (await request(app).get(`/api/v1/conversations/${groupId}/messages`).set(auth(bob.id))).body.data.messages.find((m: any) => m.id === sent.body.data.id);
    expect(gone.attachments).toEqual([]);
  });

  it('a removed member loses access', async () => {
    const f = upload(alice);
    await send(alice, { attachments: [f] });
    const temp = await mk('temp');
    const member = await prisma.conversationMember.create({ data: { conversationId: groupId, userId: temp.id } });
    expect((await download(temp, f.key)).status).toBe(200);
    await prisma.conversationMember.update({ where: { id: member.id }, data: { leftAt: new Date() } });
    expect((await download(temp, f.key)).status).toBe(403);
  });
});

describe('clean-up', () => {
  it('removes files of messages deleted over 90 days ago, and only those', async () => {
    const oldFile = upload(alice);
    const newFile = upload(alice);
    const a = (await send(alice, { attachments: [oldFile] })).body.data.id;
    const b = (await send(alice, { attachments: [newFile] })).body.data.id;
    const day = 24 * 3600 * 1000;
    await prisma.message.update({ where: { id: BigInt(a) }, data: { deletedAt: new Date(Date.now() - 91 * day), body: null } });
    await prisma.message.update({ where: { id: BigInt(b) }, data: { deletedAt: new Date(Date.now() - 10 * day), body: null } });
    state.deleted.length = 0;
    const result = await chatCleanup();
    expect(result.filesRemoved).toBeGreaterThanOrEqual(1);
    expect(state.deleted).toContain(oldFile.key);
    expect(state.deleted).not.toContain(newFile.key);
    expect(await prisma.messageAttachment.count({ where: { fileKey: oldFile.key } })).toBe(0);
    expect(await prisma.messageAttachment.count({ where: { fileKey: newFile.key } })).toBe(1);
  });
});
