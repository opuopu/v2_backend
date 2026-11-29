import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ fetched: [] as string[], answer: (_url: string): { url: string; html: string } | null => null }));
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
const images = vi.hoisted(() => ({ fetched: [] as string[], answer: null as null | { url: string; type: string; bytes: Buffer }, stored: [] as string[], putFails: false }));
vi.mock('../../src/lib/safeFetch', () => ({
  fetchHtml: async (url: string) => {
    state.fetched.push(url);
    return state.answer(url);
  },
  fetchImage: async (url: string) => {
    images.fetched.push(url);
    return images.answer;
  },
}));
vi.mock('../../src/lib/storage', () => ({
  putObject: async (key: string) => {
    if (images.putFails) throw new Error('S3 down');
    images.stored.push(key);
  },
  presignDownload: async (key: string) => `https://s3.test/${key}?signed=1`,
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { clearPreviewCache } from '../../src/modules/Message/linkPreview.service';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `LP-${tag}-${name}`, fullName: `Prev ${name}`, email: `lp-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, removed: U, sa: U;
let groupId: string;

const text = async (body: string) => {
  const res = await request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(owner.id)).send({ clientId: cid(), body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const preview = (as: U | null, id: string) => {
  const r = request(app).get(`/api/v1/messages/${id}/link-preview`);
  return as ? r.set(auth(as.id)) : r;
};
const page = (title: string) => ({ url: 'https://news.example/story', html: `<html><head><title>${title}</title><meta name="description" content="About ${title}"></head></html>` });

beforeAll(async () => {
  [owner, member, outsider, removed, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('removed'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  groupId = (await prisma.conversation.create({ data: { type: 'GROUP', name: 'Previews', createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }, { userId: removed.id }] } } })).id;
});

beforeEach(() => {
  state.fetched.length = 0;
  state.answer = () => null;
  images.fetched.length = 0;
  images.stored.length = 0;
  images.answer = null;
  images.putFails = false;
  clearPreviewCache();
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `LP-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('link preview', () => {
  it('gives a member the title and description of the first link, as plain text', async () => {
    state.answer = () => page('Big news');
    const m = await text('read https://news.example/story and https://other.example/x');
    const res = await preview(member, m.id);
    expect(res.status).toBe(200);
    expect(res.body.data.preview).toEqual({ url: 'https://news.example/story', title: 'Big news', description: 'About Big news', siteName: 'news.example', imageUrl: null });
    expect(state.fetched).toEqual(['https://news.example/story']);
  });

  const withImage = (title: string, img: string) => ({
    url: 'https://news.example/story',
    html: `<html><head><title>${title}</title><meta property="og:image" content="${img}"></head></html>`,
  });

  it('stores the page image in S3 and gives only a short presigned link, never the outside address (T-146)', async () => {
    state.answer = () => withImage('Pic', '/img/cover.png');
    const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#25d366' } }).png().toBuffer();
    images.answer = { url: 'https://news.example/img/cover.png', type: 'image/png', bytes: png };
    const m = await text('pic https://news.example/story');
    const res = await preview(member, m.id);
    expect(images.fetched).toEqual(['https://news.example/img/cover.png']); // relative og:image made absolute
    expect(images.stored).toHaveLength(1);
    // Stored as a shrunk WebP thumbnail, never the original file.
    expect(images.stored[0]).toMatch(/^LINK_PREVIEW\/[0-9a-f]{64}\.webp$/);
    expect(res.body.data.preview.imageUrl).toBe(`https://s3.test/${images.stored[0]}?signed=1`);
    expect(JSON.stringify(res.body)).not.toContain('news.example/img');
    // Kept: a second read fetches nothing and signs a fresh link.
    await preview(owner, m.id);
    expect(images.fetched).toHaveLength(1);
  });

  it('leaves the text-only preview when the image is refused or cannot be stored', async () => {
    state.answer = () => withImage('Blocked', 'http://169.254.169.254/latest/meta-data');
    const blocked = await text('blocked https://news.example/story');
    const res = await preview(member, blocked.id);
    expect(res.body.data.preview).toMatchObject({ title: 'Blocked', imageUrl: null });
    expect(images.stored).toHaveLength(0);

    clearPreviewCache();
    state.answer = () => withImage('S3 down', 'https://news.example/a.jpg');
    const jpg = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
    images.answer = { url: 'https://news.example/a.jpg', type: 'image/jpeg', bytes: jpg };
    images.putFails = true;
    const down = await text('down https://news.example/story');
    expect((await preview(member, down.id)).body.data.preview).toMatchObject({ title: 'S3 down', imageUrl: null });
  });

  it('shows text only when the image cannot be decoded, and stores nothing', async () => {
    state.answer = () => withImage('Broken', 'https://news.example/broken.png');
    // Passes the type check (PNG signature) but is not a real image.
    images.answer = {
      url: 'https://news.example/broken.png',
      type: 'image/png',
      bytes: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not really')]),
    };
    const m = await text('broken https://news.example/story');
    expect((await preview(member, m.id)).body.data.preview).toMatchObject({ title: 'Broken', imageUrl: null });
    expect(images.stored).toHaveLength(0);
  });

  it('ignores an og:image that is not a web address', async () => {
    state.answer = () => withImage('Scheme', 'file:///etc/passwd');
    const m = await text('scheme https://news.example/story');
    expect((await preview(member, m.id)).body.data.preview.imageUrl).toBeNull();
    expect(images.fetched).toHaveLength(0);
  });

  it('keeps the answer for the same link, so a busy group is fetched once', async () => {
    state.answer = () => page('Once');
    const a = await text('look https://news.example/story');
    const b = await text('again https://news.example/story');
    await preview(member, a.id);
    await preview(owner, b.id);
    await preview(member, b.id);
    expect(state.fetched).toHaveLength(1);
  });

  it('answers "no preview" when the page cannot be had, and does not keep asking', async () => {
    const m = await text('broken https://down.example/page');
    expect((await preview(member, m.id)).body.data).toEqual({ preview: null });
    expect((await preview(member, m.id)).body.data).toEqual({ preview: null });
    expect(state.fetched).toHaveLength(1);
  });

  it('has nothing for a message without a link, or one that was deleted', async () => {
    const plain = await text('no links at all');
    expect((await preview(member, plain.id)).body.data).toEqual({ preview: null });
    state.answer = () => page('Deleted one');
    const gone = await text('soon gone https://gone.example/a');
    await request(app).delete(`/api/v1/messages/${gone.id}`).set(auth(owner.id));
    expect((await preview(member, gone.id)).body.data).toEqual({ preview: null });
    expect(state.fetched).toHaveLength(0);
  });

  it('refuses a non-member, a removed member, the Super Admin and no login, and fetches nothing for them', async () => {
    state.answer = () => page('Secret');
    const m = await text('private https://news.example/secret');
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: removed.id }, data: { leftAt: new Date() } });
    for (const who of [outsider, removed, sa]) {
      const res = await preview(who, m.id);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Secret');
    }
    expect((await preview(null, m.id)).status).toBe(401);
    expect((await preview(member, 'abc')).status).toBe(404);
    expect(state.fetched).toHaveLength(0);
  });

  it('limits real fetches per person to 30 a minute, while kept answers are free', async () => {
    state.answer = () => page('Many');
    const ids: string[] = [];
    // Written straight to the database: sending 31 messages would hit the send limit before the preview limit.
    for (let i = 0; i < 31; i++) {
      const row = await prisma.message.create({ data: { conversationId: groupId, senderId: owner.id, clientId: cid(), body: `link https://many.example/p${i}` }, select: { id: true } });
      ids.push(row.id.toString());
    }
    // A person of their own, so the fetches of the earlier tests do not count against this one.
    const viewer = await mk('viewer');
    await prisma.conversationMember.create({ data: { conversationId: groupId, userId: viewer.id } });
    const results = [];
    for (const id of ids) results.push((await preview(viewer, id)).status);
    expect(results.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(results[30]).toBe(429);
    // A link already kept is still answered.
    expect((await preview(viewer, ids[0])).status).toBe(200);
  }, 60_000);
});
