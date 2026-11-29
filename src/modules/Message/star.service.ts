import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { OPEN_CHAT, requireMember } from '../Conversation/conversation.access';
import { loadFor } from './messageAction.service';
import { limitActions, limitSearch } from './rateLimits';
import { messageSelect, toMessageView } from './message.view';

// Stars are private to one person (ADR 0023). They never appear in the message view others get.
export const MAX_STARS = 1000;

export const starMessage = async (actor: Actor, id: string) => {
  await limitActions(actor.id);
  const { row } = await loadFor(actor, id);
  if (row.deletedAt) throw new AppError(409, 'This message was deleted');
  if (row.type === 'SYSTEM') throw new AppError(403, 'You are not allowed to do this');
  const already = await prisma.messageStar.findUnique({ where: { userId_messageId: { userId: actor.id, messageId: row.id } }, select: { id: true } });
  if (!already) {
    if ((await prisma.messageStar.count({ where: { userId: actor.id } })) >= MAX_STARS) throw new AppError(409, `You can star up to ${MAX_STARS} messages`);
    await prisma.messageStar.createMany({ data: [{ userId: actor.id, messageId: row.id }], skipDuplicates: true });
  }
  return { messageId: row.id.toString(), starred: true };
};

export const unstarMessage = async (actor: Actor, id: string) => {
  await limitActions(actor.id);
  const { row } = await loadFor(actor, id);
  await prisma.messageStar.deleteMany({ where: { userId: actor.id, messageId: row.id } });
  return { messageId: row.id.toString(), starred: false };
};

/**
 * The caller's starred messages, newest message first, a page at a time. Only messages of chats the caller
 * is still in (groups only, ADR 0030), and never deleted ones.
 */
export const listStarred = async (actor: Actor, before: string | undefined, limit: number) => {
  await limitSearch(actor.id);
  const rows = await prisma.messageStar.findMany({
    where: {
      userId: actor.id,
      ...(before ? { messageId: { lt: BigInt(before) } } : {}),
      // Messages the caller hid ("Delete for me") are left out (ADR 0028).
      message: { deletedAt: null, hiddenBy: { none: { userId: actor.id } }, conversation: { ...OPEN_CHAT, members: { some: { userId: actor.id, leftAt: null } } } },
    },
    orderBy: { messageId: 'desc' },
    take: limit + 1,
    select: {
      message: {
        select: {
          ...messageSelect,
          conversation: { select: { id: true, type: true, name: true } },
        },
      },
    },
  });
  const page = rows.slice(0, limit);
  const items = page.map(({ message }) => ({
    message: toMessageView(message),
    conversation: {
      id: message.conversation.id,
      type: message.conversation.type,
      title: message.conversation.name ?? 'Chat',
    },
  }));
  return { items, nextBefore: rows.length > limit ? page[page.length - 1].message.id.toString() : null };
};

/** Which messages of one chat the caller has starred, so the open chat can draw its stars. */
export const starredIds = async (actor: Actor, conversationId: string) => {
  await limitSearch(actor.id);
  await requireMember(actor, conversationId);
  const rows = await prisma.messageStar.findMany({
    where: { userId: actor.id, message: { conversationId, deletedAt: null, hiddenBy: { none: { userId: actor.id } } } },
    orderBy: { messageId: 'desc' },
    take: MAX_STARS,
    select: { messageId: true },
  });
  return { messageIds: rows.map((r) => r.messageId.toString()) };
};
