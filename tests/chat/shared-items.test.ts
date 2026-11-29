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
import { linksIn } from '../../src/modules/Message/shared.service';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const cid = () => randomUUID().replace(/-/g, '').slice(0, 20);
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `SH-${tag}-${name}`, fullName: `Shared ${name}`, email: `sh-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let owner: U, member: U, outsider: U, removed: U, sa: U;
let groupId: string, otherId: string;

const file = (name: string, mimeType: string) => ({ key: `CHAT_ATTACHMENT/x/${tag}-${name}`, name, mimeType, size: 1000 });
// Messages with files are written straight to the database; the S3 checks of the send route are covered in attachments.test.ts.
const send = async (body: string | undefined, attachments: ReturnType<typeof file>[] = [], id = groupId, as = owner) => {
  if (attachments.length === 0) {
    const res = await request(app).post(`/api/v1/conversations/${id}/messages`).set(auth(as.id)).send({ clientId: cid(), body });
    expect(res.status).toBe(201);
    return res.body.data as { id: string };
  }
  const m = await prisma.message.create({
    data: {
      conversationId: id,
      senderId: as.id,
      type: 'FILE',
      clientId: cid(),
      body: body ?? null,
      attachments: { create: attachments.map((a) => ({ fileKey: a.key, name: a.name, mimeType: a.mimeType, sizeBytes: a.size })) },
    },
    select: { id: true },
  });
  return { id: m.id.toString() };
};
const shared = (as: U | null, id: string, query: string) => {
  const r = request(app).get(`/api/v1/conversations/${id}/shared?${query}`);
  return as ? r.set(auth(as.id)) : r;
};

beforeAll(async () => {
  [owner, member, outsider, removed, sa] = await Promise.all([mk('owner'), mk('member'), mk('outsider'), mk('removed'), mk('sa', { systemRole: 'SUPER_ADMIN' })]);
  const make = async (name: string, withRemoved: boolean) =>
    (
      await prisma.conversation.create({
        data: {
          type: 'GROUP',
          name,
          createdById: owner.id,
          members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: member.id }, ...(withRemoved ? [{ userId: removed.id }] : [])] },
        },
      })
    ).id;
  groupId = await make('Shared items', true);
  otherId = await make('Other chat', false);
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `SH-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.message.updateMany({ where: { senderId: { in: ids } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('link extraction', () => {
  it('finds addresses and drops sentence punctuation', () => {
    expect(linksIn('see https://a.test/x, and (http://b.test/y). Done!')).toEqual(['https://a.test/x', 'http://b.test/y']);
    expect(linksIn('no links here')).toEqual([]);
    expect(linksIn('https://a.test https://a.test')).toEqual(['https://a.test']);
  });
});

describe('shared items', () => {
  it('splits photos and videos, other files and links, newest first', async () => {
    await send('look', [file('a.png', 'image/png'), file('plan.pdf', 'application/pdf')]);
    await send(undefined, [file('clip.mp4', 'video/mp4')]);
    await send('read https://docs.test/page and https://other.test/x.');
    await send('just talking');

    const media = (await shared(member, groupId, 'kind=media')).body.data;
    expect(media.items.map((i: any) => i.attachment.name)).toEqual(['clip.mp4', 'a.png']);
    expect(media.items[0].sender.fullName).toBe('Shared owner');
    expect(media.nextBefore).toBeNull();

    const files = (await shared(member, groupId, 'kind=files')).body.data;
    expect(files.items.map((i: any) => i.attachment.name)).toEqual(['plan.pdf']);
    expect(files.items[0].attachment).toMatchObject({ mimeType: 'application/pdf', size: 1000 });

    const links = (await shared(member, groupId, 'kind=links')).body.data;
    expect(links.items.map((i: any) => i.url)).toEqual(['https://docs.test/page', 'https://other.test/x']);
  });

  it('pages with a cursor', async () => {
    const first = (await shared(member, groupId, 'kind=media&limit=1')).body.data;
    expect(first.items).toHaveLength(1);
    expect(first.nextBefore).not.toBeNull();
    const second = (await shared(member, groupId, `kind=media&limit=1&before=${first.nextBefore}`)).body.data;
    expect(second.items).toHaveLength(1);
    expect(second.items[0].attachment.name).not.toBe(first.items[0].attachment.name);
  });

  it('leaves out deleted messages and their files', async () => {
    const m = await send('gone https://deleted.test/z', [file('secret.png', 'image/png')]);
    expect((await request(app).delete(`/api/v1/messages/${m.id}`).set(auth(owner.id))).status).toBe(200);
    const media = JSON.stringify((await shared(member, groupId, 'kind=media')).body);
    const links = JSON.stringify((await shared(member, groupId, 'kind=links')).body);
    expect(media).not.toContain('secret.png');
    expect(links).not.toContain('deleted.test');
  });

  it('never shows another chat’s items', async () => {
    await send('only here https://elsewhere.test/q', [file('elsewhere.png', 'image/png')], otherId);
    expect(JSON.stringify((await shared(member, groupId, 'kind=media')).body)).not.toContain('elsewhere.png');
    expect(JSON.stringify((await shared(member, groupId, 'kind=links')).body)).not.toContain('elsewhere.test');
  });

  it('refuses a non-member, a removed member, the Super Admin and no login', async () => {
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: removed.id }, data: { leftAt: new Date() } });
    for (const who of [outsider, removed, sa]) {
      const res = await shared(who, groupId, 'kind=media');
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('a.png');
    }
    expect((await shared(null, groupId, 'kind=media')).status).toBe(401);
  });

  it('rejects a bad kind, a bad cursor and a bad id', async () => {
    expect((await shared(member, groupId, 'kind=audio')).status).toBeGreaterThanOrEqual(400);
    expect((await shared(member, groupId, 'kind=media&before=abc')).status).toBeGreaterThanOrEqual(400);
    expect((await shared(member, 'not-an-id', 'kind=media')).status).toBe(404);
  });
});
