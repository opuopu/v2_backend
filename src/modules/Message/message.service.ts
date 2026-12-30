import { Prisma } from '../../../generated/prisma/client';
import { canSendMessage } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { broadcast, onlineUsers } from '../../lib/realtime';
import { prisma } from '../../lib/prisma';
import { activeMemberIds, OPEN_CHAT, requireMember } from '../Conversation/conversation.access';
import { lastSeenOf } from '../Chat/lastSeen';
import { queueChatPush } from '../Push/push.deliver';
import { publishChat } from './chatPublish';
import { AROUND_SIDE, CHANGES_LIMIT, MESSAGES_PER_MINUTE, THREAD_MESSAGES_PER_MINUTE } from './message.constant';
import type { ListMessagesQuery, SendMessageInput } from './message.validation';
import { checkAttachments } from './attachment';
import { createSharedRateLimiter } from '../../lib/sharedRateLimit';
import { chatRateLimitStore, limitActions, limitPresence } from './rateLimits';
import { checkReplyTarget, notifyMentions, resolveMentionAll, resolveMentions } from './mention';
import { messageSelect, toMessageView } from './message.view';

const FORBIDDEN = 'You are not allowed to do this';

const typingLimiter = createSharedRateLimiter(chatRateLimitStore, 'chat-typing', { max: 5, windowMs: 10_000 });
const sendLimiter = createSharedRateLimiter(chatRateLimitStore, 'chat-send', { max: MESSAGES_PER_MINUTE, windowMs: 60_000 });
const threadSendLimiter = createSharedRateLimiter(chatRateLimitStore, 'chat-thread-send', { max: THREAD_MESSAGES_PER_MINUTE, windowMs: 60_000 });

const existingFor = (senderId: string, clientId: string) =>
  prisma.message.findUnique({
    where: { senderId_clientId: { senderId, clientId } },
    select: messageSelect,
  });

/**
 * Saves a message, then tells the members. A retry with the same clientId returns the first
 * message and publishes nothing, so a double click or a replayed request never makes a copy.
 */
export const sendMessage = async (actor: Actor, conversationId: string, input: SendMessageInput) => {
  const loaded = await requireMember(actor, conversationId);
  const { ref, conversation } = loaded;
  if (!canSendMessage(actor, ref)) throw new AppError(403, FORBIDDEN);

  const already = await existingFor(actor.id, input.clientId);
  if (already) {
    if (already.conversationId !== conversationId) throw new AppError(409, 'This clientId was used in another chat');
    return { message: toMessageView(already), created: false };
  }

  const limit = await sendLimiter.consume(actor.id);
  if (!limit.allowed) throw new AppError(429, 'You are sending messages too fast. Try again in a moment.');
  // ADR 0119: the chat as a whole, so several accounts together cannot flood one thread.
  const thread = await threadSendLimiter.consume(conversationId);
  if (!thread.allowed) {
    await sendLimiter.refund(actor.id);
    throw new AppError(429, `This chat is getting too many messages. Try again in ${Math.max(1, thread.retryAfterSeconds)} seconds.`);
  }

  const replyToId = input.replyToId === undefined ? null : BigInt(input.replyToId);
  if (replyToId !== null) await checkReplyTarget(conversationId, replyToId);
  const named = await resolveMentions(conversationId, actor.id, input.mentionIds);
  const mentionIds = input.mentionAll ? [...new Set([...named, ...(await resolveMentionAll(actor, loaded))])] : named;
  const attachments = await checkAttachments(actor, input.attachments);

  let row;
  let publishMentions: () => Promise<void> = async () => undefined;
  try {
    row = await prisma.$transaction(async (tx) => {
      const created = await tx.message.create({
        data: {
          conversationId,
          senderId: actor.id,
          type: attachments.length > 0 ? 'FILE' : 'TEXT',
          body: input.body,
          clientId: input.clientId,
          replyToId,
          mentionIds,
          attachments: { create: attachments.map((a) => ({ fileKey: a.key, name: a.name, mimeType: a.mimeType, sizeBytes: a.size })) },
        },
        select: messageSelect,
      });
      // The same uploaded file cannot ride on two messages.
      if (attachments.length > 0) {
        const used = await tx.messageAttachment.count({ where: { fileKey: { in: attachments.map((a) => a.key) } } });
        if (used > attachments.length) throw new AppError(409, 'A file was already sent');
      }
      // Most messages mention nobody, so the sender's name is only read when there is someone to notify.
      if (mentionIds.length > 0) {
        const sender = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { fullName: true } });
        const mentions = await notifyMentions(tx, mentionIds, {
          conversationId,
          messageId: created.id,
          senderId: actor.id,
          senderName: sender.fullName,
          body: input.body ?? '',
        });
        publishMentions = mentions.publish;
      }
      // Only ever move the "last message" forward. Two sends can commit in a different order than their ids
      // were issued, and the older one must not overwrite the newer.
      await tx.conversation.updateMany({
        where: { id: conversationId, OR: [{ lastMessageId: null }, { lastMessageId: { lt: created.id } }] },
        data: { lastMessageId: created.id, lastMessageAt: created.createdAt },
      });
      // A new message brings an archived group back to the main list.
      if (conversation.isArchived) {
        await tx.conversation.updateMany({ where: { id: conversationId, isArchived: true }, data: { isArchived: false } });
      }
      // Unread goes up by one for each other member who has not already read past this message
      // (a message saved a moment late can have an id below someone's read position).
      await tx.conversationMember.updateMany({
        where: { conversationId, leftAt: null, userId: { not: actor.id }, OR: [{ lastReadMessageId: null }, { lastReadMessageId: { lt: created.id } }] },
        data: { unreadCount: { increment: 1 } },
      });
      // The sender has seen their own message, unless they have already read past it (never move backwards).
      // Messages from others that were saved a moment later (higher id) are still unread, so they are kept in the count.
      const newer = await tx.message.count({ where: { conversationId, id: { gt: created.id }, senderId: { not: actor.id }, deletedAt: null } });
      await tx.conversationMember.updateMany({
        where: { conversationId, userId: actor.id, OR: [{ lastReadMessageId: null }, { lastReadMessageId: { lt: created.id } }] },
        data: { lastReadMessageId: created.id, unreadCount: newer },
      });
      return created;
    }, { maxWait: 5000, timeout: 10000 });
  } catch (err) {
    // A second send with the same clientId won the race: return the saved one.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const saved = await existingFor(actor.id, input.clientId);
      if (saved) return { message: toMessageView(saved), created: false };
    }
    throw err;
  }

  const message = toMessageView(row);
  await publishMentions();
  await publishChat(await activeMemberIds(conversationId), { type: 'message', action: 'new', conversationId, message });
  await queueChatPush(row.id); // the worker decides who is pushed (ADR 0029); never fails the send
  return { message, created: true };
};

const keyset = (id: string) => BigInt(id);

/** Oldest first inside the page, so a client can append or prepend without sorting. */
export const listMessages = async (actor: Actor, conversationId: string, query: ListMessagesQuery) => {
  await requireMember(actor, conversationId);
  // Messages the reader deleted for themselves (MessageHidden) are left out for them only.
  const base = { conversationId, hiddenBy: { none: { userId: actor.id } } };
  const take = query.limit;

  if (query.after !== undefined) {
    const rows = await prisma.message.findMany({
      where: { ...base, id: { gt: keyset(query.after) } },
      orderBy: { id: 'asc' },
      take: take + 1,
      select: messageSelect,
    });
    const hasMoreAfter = rows.length > take;
    return { messages: rows.slice(0, take).map(toMessageView), hasMoreBefore: false, hasMoreAfter };
  }

  if (query.changedSince !== undefined) {
    const since = new Date(query.changedSince);
    const rows = await prisma.message.findMany({
      where: { ...base, OR: [{ editedAt: { gte: since } }, { deletedAt: { gte: since } }] },
      orderBy: { id: 'asc' },
      take: CHANGES_LIMIT + 1,
      select: messageSelect,
    });
    // hasMoreAfter: more than CHANGES_LIMIT changes remain, so the client should reload the conversation.
    return { messages: rows.slice(0, CHANGES_LIMIT).map(toMessageView), hasMoreBefore: false, hasMoreAfter: rows.length > CHANGES_LIMIT };
  }

  if (query.around !== undefined) {
    const target = keyset(query.around);
    const centre = await prisma.message.findFirst({ where: { ...base, id: target }, select: { id: true } });
    if (!centre) throw new AppError(404, 'Message not found');
    const [before, after] = await Promise.all([
      prisma.message.findMany({
        where: { ...base, id: { lte: target } },
        orderBy: { id: 'desc' },
        take: AROUND_SIDE + 2,
        select: messageSelect,
      }),
      prisma.message.findMany({
        where: { ...base, id: { gt: target } },
        orderBy: { id: 'asc' },
        take: AROUND_SIDE + 1,
        select: messageSelect,
      }),
    ]);
    const hasMoreBefore = before.length > AROUND_SIDE + 1;
    const hasMoreAfter = after.length > AROUND_SIDE;
    const rows = [...before.slice(0, AROUND_SIDE + 1).reverse(), ...after.slice(0, AROUND_SIDE)];
    return { messages: rows.map(toMessageView), hasMoreBefore, hasMoreAfter };
  }

  // Default and `before`: the newest page, or the page before a cursor. Keyset on (conversationId, id).
  const rows = await prisma.message.findMany({
    where: { ...base, ...(query.before !== undefined ? { id: { lt: keyset(query.before) } } : {}) },
    orderBy: { id: 'desc' },
    take: take + 1,
    select: messageSelect,
  });
  const hasMoreBefore = rows.length > take;
  return { messages: rows.slice(0, take).reverse().map(toMessageView), hasMoreBefore, hasMoreAfter: false };
};

/**
 * Opening a conversation marks it read up to the newest message (or up to `messageId`). Read
 * receipts come from lastReadMessageId, so there is no per-message table.
 */
export const markRead = async (actor: Actor, conversationId: string, messageId?: string) => {
  await requireMember(actor, conversationId);
  const conversation = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: { lastMessageId: true },
  });
  const newest = conversation.lastMessageId;
  let target = messageId !== undefined ? keyset(messageId) : newest;
  if (target !== null && newest !== null && target > newest) target = newest;

  const me = await prisma.conversationMember.findUniqueOrThrow({
    where: { conversationId_userId: { conversationId, userId: actor.id } },
    select: { lastReadMessageId: true },
  });
  // Never move the marker backwards.
  const lastRead = target !== null && (me.lastReadMessageId === null || target > me.lastReadMessageId) ? target : me.lastReadMessageId;

  const unreadCount =
    lastRead === null || newest === null || lastRead >= newest
      ? 0
      : await prisma.message.count({
          where: { conversationId, id: { gt: lastRead }, senderId: { not: actor.id }, deletedAt: null },
        });

  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId, userId: actor.id } },
    data: { lastReadMessageId: lastRead, unreadCount },
  });
  await publishChat(await activeMemberIds(conversationId), {
    type: 'read',
    conversationId,
    userId: actor.id,
    lastReadMessageId: lastRead === null ? null : lastRead.toString(),
  });
  return { conversationId, lastReadMessageId: lastRead === null ? null : lastRead.toString(), unreadCount };
};

/**
 * "Mark as unread": the chat shows as unread again in the caller's own list (a count of at least 1).
 * The read position and what others see are not changed. Opening the chat clears it as usual.
 */
export const markUnread = async (actor: Actor, conversationId: string) => {
  await limitActions(actor.id);
  await requireMember(actor, conversationId);
  await prisma.conversationMember.updateMany({
    where: { conversationId, userId: actor.id, leftAt: null, unreadCount: 0 },
    data: { unreadCount: 1 },
  });
  const me = await prisma.conversationMember.findUniqueOrThrow({
    where: { conversationId_userId: { conversationId, userId: actor.id } },
    select: { unreadCount: true },
  });
  return { conversationId, unreadCount: me.unreadCount };
};

/** The badge: unread messages in conversations that are not muted. Mentions are handled by notifications. */
export const unreadTotal = async (actor: Actor) => {
  const now = new Date();
  const rows = await prisma.conversationMember.findMany({
    where: {
      userId: actor.id,
      leftAt: null,
      unreadCount: { gt: 0 },
      conversation: OPEN_CHAT,
      OR: [{ mutedUntil: null }, { mutedUntil: { lte: now } }],
    },
    select: { conversationId: true, unreadCount: true },
  });
  return {
    total: rows.reduce((sum, r) => sum + r.unreadCount, 0),
    conversations: rows.map((r) => ({ conversationId: r.conversationId, unreadCount: r.unreadCount })),
  };
};

/** "Typing..." for the other members. Not stored; best effort; rate limited per person and chat. */
export const typing = async (actor: Actor, conversationId: string) => {
  const { ref } = await requireMember(actor, conversationId);
  if (!canSendMessage(actor, ref)) throw new AppError(403, FORBIDDEN);
  const limit = await typingLimiter.consume(`${actor.id}:${conversationId}`);
  if (!limit.allowed) throw new AppError(429, 'Too many typing events');
  const others = (await activeMemberIds(conversationId)).filter((id) => id !== actor.id);
  await broadcast(others, { type: 'typing', conversationId, userId: actor.id });
  return { sent: others.length };
};

/**
 * Which members of the conversation are online now, from Centrifugo presence, and when the
 * others were last seen (T-144: only for members, and only when both show their last seen).
 */
export const presence = async (actor: Actor, conversationId: string) => {
  await limitPresence(actor.id);
  await requireMember(actor, conversationId);
  const members = await activeMemberIds(conversationId);
  const online = await onlineUsers(members);
  return { online, lastSeen: await lastSeenOf(actor.id, members, online) };
};
