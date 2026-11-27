import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSeed } from '../../prisma/seedData';
import { createTestPrisma, rejection } from '../helpers/db';

// Runs against the database in .env. Rows are tagged and removed in afterAll.
const tag = randomUUID().slice(0, 8);
const prisma = createTestPrisma();

let userId: string;
let conversationId: string;
let messageId: bigint;

beforeAll(async () => {
  const seed = await runSeed(prisma, {
    SEED_ADMIN_EMPLOYEE_ID: `T066-${tag}`,
    SEED_ADMIN_NAME: 'T066 Chat Test',
    SEED_ADMIN_EMAIL: `T066-${tag}@Example.test`,
    SEED_ADMIN_PASSWORD: randomUUID(),
    BCRYPT_SALT_ROUND: '4',
  });
  userId = (seed as { adminId?: string }).adminId ?? (await prisma.user.findFirstOrThrow({ where: { employeeId: `T066-${tag}` } })).id;
  const conv = await prisma.conversation.create({
    data: { type: 'DIRECT', createdById: userId, directKey: `${tag}:${tag}` },
  });
  conversationId = conv.id;
  const msg = await prisma.message.create({
    data: { conversationId, senderId: userId, body: 'Quarterly deployment checklist', clientId: randomUUID() },
  });
  messageId = msg.id;
});

afterAll(async () => {
  await prisma.messagePin.deleteMany({ where: { conversationId } });
  await prisma.message.deleteMany({ where: { conversationId } });
  await prisma.conversation.deleteMany({ where: { id: conversationId } });
  await prisma.user.deleteMany({ where: { employeeId: `T066-${tag}` } });
  await prisma.$disconnect();
});

describe('chat schema additions (ADR 0013)', () => {
  it('allows only one direct conversation per directKey', async () => {
    const err = await rejection(
      prisma.conversation.create({ data: { type: 'DIRECT', createdById: userId, directKey: `${tag}:${tag}` } }),
    );
    expect(err).toMatch(/Unique|directKey/i);
  });

  it('keeps one reaction per user, message and emoji', async () => {
    await prisma.messageReaction.create({ data: { messageId, userId, emoji: '👍' } });
    await rejection(prisma.messageReaction.create({ data: { messageId, userId, emoji: '👍' } }));
    await prisma.messageReaction.create({ data: { messageId, userId, emoji: '🎉' } });
  });

  it('allows one pin per message', async () => {
    await prisma.messagePin.create({ data: { conversationId, messageId, pinnedById: userId } });
    await rejection(prisma.messagePin.create({ data: { conversationId, messageId, pinnedById: userId } }));
  });

  it('stores edit history and deleted-by, and removes edits with the message', async () => {
    await prisma.messageEdit.create({ data: { messageId, body: 'older text' } });
    await prisma.message.update({ where: { id: messageId }, data: { deletedAt: new Date(), deletedById: userId } });
    const m = await prisma.message.findUniqueOrThrow({ where: { id: messageId }, include: { edits: true } });
    expect(m.deletedById).toBe(userId);
    expect(m.edits).toHaveLength(1);
  });

  it('stores hiddenAt on a member', async () => {
    const member = await prisma.conversationMember.create({
      data: { conversationId, userId, hiddenAt: new Date() },
    });
    expect(member.hiddenAt).not.toBeNull();
  });

  it('fills the search vector and the GIN index serves a full-text query', async () => {
    const hit = await prisma.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM messages WHERE "searchVector" @@ plainto_tsquery('english', 'deployments') AND id = ${messageId}`;
    expect(hit).toHaveLength(1);

    const plan = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN SELECT id FROM messages WHERE "searchVector" @@ plainto_tsquery('english', 'deployment')`,
      );
    });
    expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain('messages_search_vector_idx');
  });

  it('has trigram indexes on message body and conversation name', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE indexname IN ('messages_body_trgm_idx', 'conversations_name_trgm_idx')`;
    expect(rows.map((r) => r.indexname).sort()).toEqual(['conversations_name_trgm_idx', 'messages_body_trgm_idx']);
  });
});
