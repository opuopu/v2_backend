import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
  headObject: async () => ({ size: 10, contentType: 'image/png' }),
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

// ADR 0119: one chat takes at most 60 messages a minute from all its members together, on top of 30 a person.

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `TSL-${tag}-${name}`, fullName: `Tsl ${name}`, email: `tsl-${tag}-${name}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });
const group = async (owner: U, others: U[], name: string) =>
  (
    await prisma.conversation.create({
      data: { type: 'GROUP', name: `${name} ${tag}`, createdById: owner.id, members: { create: [{ userId: owner.id, role: 'OWNER' }, ...others.map((o) => ({ userId: o.id }))] } },
      select: { id: true },
    })
  ).id;
const send = (as: U, conversationId: string) =>
  request(app).post(`/api/v1/conversations/${conversationId}/messages`).set(auth(as.id)).send({ clientId: `tsl-${randomUUID().slice(0, 18)}`, body: 'hello' });

let a: U, b: U, c: U;
let busy = '';
let quiet = '';

beforeAll(async () => {
  [a, b, c] = await Promise.all([mk('a'), mk('b'), mk('c')]);
  busy = await group(a, [b, c], 'Busy');
  quiet = await group(c, [a], 'Quiet');
}, 60_000);

afterAll(async () => {
  const ids = [a, b, c].map((u) => u.id);
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
}, 60_000);

describe('per-chat send limit (ADR 0119)', () => {
  it('stops the 61st message of a minute in one chat across all members; other chats and the person limit are untouched', async () => {
    const statuses: number[] = [];
    // 25 + 25 + 10: nobody passes the 30-a-person limit, the chat reaches 60.
    for (const [who, n] of [[a, 25], [b, 25], [c, 10]] as const) for (let i = 0; i < n; i++) statuses.push((await send(who, busy)).status);
    expect(statuses.every((s) => s === 201), JSON.stringify(statuses)).toBe(true);

    const over = await send(c, busy);
    expect(over.status).toBe(429);
    expect(over.body.message).toMatch(/^This chat is getting too many messages\. Try again in \d+ seconds\.$/);
    expect(await prisma.message.count({ where: { conversationId: busy } })).toBe(60);

    // Another chat has its own count, and the refused message did not use up c's own allowance.
    for (let i = 0; i < 19; i++) expect((await send(c, quiet)).status).toBe(201);
    expect((await send(c, quiet)).status).toBe(201);
    // c has now sent 30 this minute: the person limit answers as before.
    expect((await send(c, quiet)).body.message).toBe('You are sending messages too fast. Try again in a moment.');
  }, 120_000);
});
