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
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `HD-${tag}-${name}`, fullName: `Hidden ${name}`, email: `hd-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

let ann: U, bo: U;
let groupId: string;
let hiddenId: bigint, shownId: bigint;

const messagesFor = async (as: U) => ((await request(app).get(`/api/v1/conversations/${groupId}/messages`).set(auth(as.id))).body.data.messages as { id: string }[]).map((m) => m.id);
const searchFor = async (as: U) => (await request(app).get('/api/v1/chat/search').query({ q: 'quokkaterm' }).set(auth(as.id))).body.data as unknown;
const sharedFor = async (as: U) => JSON.stringify((await request(app).get(`/api/v1/conversations/${groupId}/shared`).query({ kind: 'links' }).set(auth(as.id))).body.data);

beforeAll(async () => {
  [ann, bo] = await Promise.all([mk('ann'), mk('bo')]);
  groupId = (await prisma.conversation.create({ data: { type: 'GROUP', name: 'Hidden group', createdById: ann.id, members: { create: [{ userId: ann.id, role: 'OWNER' }, { userId: bo.id }] } } })).id;
  const mkMsg = (body: string, clientId: string) => prisma.message.create({ data: { conversationId: groupId, senderId: bo.id, body, clientId }, select: { id: true } });
  hiddenId = (await mkMsg('quokkaterm hidden https://example.test/hidden', `h-${tag}`)).id;
  shownId = (await mkMsg('quokkaterm shown https://example.test/shown', `s-${tag}`)).id;
  await prisma.messageHidden.create({ data: { messageId: hiddenId, userId: ann.id } });
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `HD-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('messages hidden with "Delete for me"', () => {
  it('leaves the hidden message out of the reader list and keeps it for everyone else', async () => {
    expect(await messagesFor(ann)).toEqual([shownId.toString()]);
    expect(await messagesFor(bo)).toEqual([hiddenId.toString(), shownId.toString()]);
  });

  it('leaves it out of the reader search and still finds it for others', async () => {
    const mine = JSON.stringify(await searchFor(ann));
    expect(mine).toContain(shownId.toString());
    expect(mine).not.toContain(`"${hiddenId.toString()}"`);
    expect(JSON.stringify(await searchFor(bo))).toContain(`"${hiddenId.toString()}"`);
  });

  it('leaves it out of the reader shared links and still shows it to others', async () => {
    expect(await sharedFor(ann)).not.toContain('example.test/hidden');
    expect(await sharedFor(ann)).toContain('example.test/shown');
    expect(await sharedFor(bo)).toContain('example.test/hidden');
  });
});
