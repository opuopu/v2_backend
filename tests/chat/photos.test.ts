import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ stored: new Map<string, { size: number; contentType: string | null }>() }));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async (key: string) => state.stored.get(key) ?? null,
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

// T-142: profile photos, group photo and group description.
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `PH-${tag}-${name}`, fullName: `Pho ${name}`, email: `ph-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

let owner: U, admin: U, member: U, outsider: U;
let groupId: string;

const photo = (who: U, size = 50_000, contentType: string | null = 'image/png') => {
  const key = `AVATAR/${who.id}/${randomUUID()}-me.png`;
  state.stored.set(key, { size, contentType });
  return key;
};
const setMine = (as: U, key: string) => request(app).put('/api/v1/users/me/photo').set(auth(as.id)).send({ key });
const patch = (as: U, body: object) => request(app).patch(`/api/v1/conversations/${groupId}`).set(auth(as.id)).send(body);
const download = (as: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));
const lines = async () =>
  (await prisma.message.findMany({ where: { conversationId: groupId, type: 'SYSTEM' }, orderBy: { id: 'asc' }, select: { body: true } })).map((m) => m.body);

beforeAll(async () => {
  [owner, admin, member, outsider] = await Promise.all([mk('owner'), mk('admin'), mk('member'), mk('outsider')]);
  groupId = (
    await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Photos', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: admin.id, role: 'ADMIN' }, { userId: member.id }] } },
    })
  ).id;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `PH-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('own profile photo', () => {
  it('sets, reads and removes the caller’s own photo, and others see it in the conversation', async () => {
    const key = photo(member);
    const res = await setMine(member, key);
    expect(res.status).toBe(200);
    expect(res.body.data.avatarKey).toBe(key);
    expect((await request(app).get('/api/v1/users/me/photo').set(auth(member.id))).body.data.avatarKey).toBe(key);
    const seen = await request(app).get(`/api/v1/conversations/${groupId}`).set(auth(owner.id));
    expect(seen.body.data.members.find((m: { userId: string }) => m.userId === member.id).avatarKey).toBe(key);
    // Any active colleague may open a current profile photo.
    expect((await download(outsider, key)).status).toBe(200);
    expect((await request(app).delete('/api/v1/users/me/photo').set(auth(member.id))).body.data.avatarKey).toBeNull();
    // A photo that is no longer in use is only for its uploader.
    expect((await download(outsider, key)).status).toBe(403);
    expect((await download(member, key)).status).toBe(200);
  });

  it('refuses someone else’s upload, a non-avatar key, a missing file, a non-image and a file over 2 MB', async () => {
    expect((await setMine(member, photo(owner))).status).toBe(400);
    expect((await setMine(member, `CHAT_ATTACHMENT/${member.id}/${randomUUID()}-a.png`)).status).toBe(400);
    expect((await setMine(member, `AVATAR/${member.id}/${randomUUID()}-gone.png`)).status).toBe(400);
    expect((await setMine(member, photo(member, 1000, 'application/pdf'))).status).toBe(400);
    expect((await setMine(member, photo(member, 1000, 'image/gif'))).status).toBe(400);
    expect((await setMine(member, photo(member, 2 * 1024 * 1024 + 1))).status).toBe(400);
    expect((await request(app).get('/api/v1/users/me/photo').set(auth(member.id))).body.data.avatarKey).toBeNull();
  });

  it('does not offer or serve a blocked person’s photo', async () => {
    const key = photo(admin);
    expect((await setMine(admin, key)).status).toBe(200);
    await prisma.user.update({ where: { id: admin.id }, data: { accountStatus: 'BLOCKED' } });
    try {
      const seen = await request(app).get(`/api/v1/conversations/${groupId}`).set(auth(owner.id));
      expect(seen.body.data.members.find((m: { userId: string }) => m.userId === admin.id).avatarKey).toBeNull();
      expect((await download(owner, key)).status).toBe(403);
    } finally {
      await prisma.user.update({ where: { id: admin.id }, data: { accountStatus: 'ACTIVE', avatarKey: null } });
    }
  });
});

describe('group photo and description', () => {
  it('lets the Owner and an Admin change both, each with a history line', async () => {
    const key = photo(admin);
    const res = await patch(admin, { avatarKey: key });
    expect(res.status).toBe(200);
    expect(res.body.data.avatarKey).toBe(key);
    const desc = await patch(owner, { description: '  Weekly planning  ' });
    expect(desc.status).toBe(200);
    expect(desc.body.data.description).toBe('Weekly planning');
    expect((await patch(owner, { description: '' })).body.data.description).toBeNull();
    expect(await lines()).toEqual(
      expect.arrayContaining(['Pho admin changed the group photo', 'Pho owner changed the group description', 'Pho owner removed the group description']),
    );
    // Members open the group photo; a person outside the group does not.
    expect((await download(member, key)).status).toBe(200);
    expect((await download(outsider, key)).status).toBe(403);
  });

  it('refuses a Member, someone else’s upload, a non-image and a description over 512 characters', async () => {
    expect((await patch(member, { description: 'mine now' })).status).toBe(403);
    expect((await patch(member, { avatarKey: photo(member) })).status).toBe(403);
    expect((await patch(owner, { avatarKey: photo(member) })).status).toBe(400);
    expect((await patch(owner, { avatarKey: photo(owner, 1000, 'text/plain') })).status).toBe(400);
    expect((await patch(owner, { avatarKey: photo(owner, 3 * 1024 * 1024) })).status).toBe(400);
    expect((await patch(owner, { description: 'x'.repeat(513) })).status).toBe(400);
    expect((await patch(owner, { description: 'x'.repeat(512) })).status).toBe(200);
  });

  it('stops serving the group photo to a removed member', async () => {
    const key = photo(owner);
    expect((await patch(owner, { avatarKey: key })).status).toBe(200);
    expect((await download(member, key)).status).toBe(200);
    await prisma.conversationMember.update({ where: { conversationId_userId: { conversationId: groupId, userId: member.id } }, data: { leftAt: new Date() } });
    expect((await download(member, key)).status).toBe(403);
    expect((await patch(owner, { avatarKey: null })).body.data.avatarKey).toBeNull();
    expect(await lines()).toContain('Pho owner removed the group photo');
  });
});
