import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { notify } from '../Notification/notification.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { activeMemberIds } from '../Conversation/conversation.access';
import { chatRoleOf } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import type { ConversationRef } from '../../authz/types';
import { createSharedRateLimiter } from '../../lib/sharedRateLimit';
import { chatRateLimitStore } from './rateLimits';

/** Mentions must name other active members of the same conversation. */
export const resolveMentions = async (conversationId: string, senderId: string, ids: string[]): Promise<string[]> => {
  const unique = [...new Set(ids)].filter((id) => id !== senderId);
  if (unique.length === 0) return [];
  const members = new Set(await activeMemberIds(conversationId));
  if (!unique.every((id) => members.has(id))) throw new AppError(400, 'You can only mention members of this chat');
  return unique;
};

/** In a large ordinary group only an Owner or Admin may notify everyone. */
export const LARGE_GROUP = 5;
const MENTION_ALL_PER_DAY = 5;
const mentionAllLimiter = createSharedRateLimiter(chatRateLimitStore, 'chat-mention-all', { max: MENTION_ALL_PER_DAY, windowMs: 24 * 60 * 60 * 1000 });

/** Checks the rules for "@all" and returns everyone else in the chat. Call it once the message is known to be new. */
export const resolveMentionAll = async (
  actor: Actor,
  loaded: { conversation: { id: string; type: 'GROUP' | 'DIRECT' | 'PROJECT' }; ref: ConversationRef },
): Promise<string[]> => {
  const { conversation, ref } = loaded;
  const others = (await activeMemberIds(conversation.id)).filter((id) => id !== actor.id);
  const role = chatRoleOf(actor, ref);
  if (conversation.type === 'GROUP' && others.length + 1 > LARGE_GROUP && role !== 'OWNER' && role !== 'ADMIN') {
    throw new AppError(403, 'Only an owner or admin can mention everyone in a large group');
  }
  const limit = await mentionAllLimiter.consume(`${actor.id}:${conversation.id}`);
  if (!limit.allowed) throw new AppError(429, `You can mention everyone ${MENTION_ALL_PER_DAY} times a day in a group. Try again later.`);
  return others;
};

/** A reply must quote a message of the same conversation. */
export const checkReplyTarget = async (conversationId: string, replyToId: bigint): Promise<void> => {
  const target = await prisma.message.findFirst({ where: { id: replyToId, conversationId }, select: { id: true } });
  if (!target) throw new AppError(400, 'The message you are replying to is not in this chat');
};

const PREVIEW = 100;

/**
 * One notification per mentioned person, saved in the caller's transaction. A mention notifies
 * even when the chat is muted. Returns `publish` to run after commit.
 */
export const notifyMentions = (
  tx: Prisma.TransactionClient,
  recipients: string[],
  info: { conversationId: string; messageId: bigint; senderId: string; senderName: string; body: string },
) =>
  notify(tx, recipients, NOTIFICATION_TYPE.CHAT_MENTION, {
    conversationId: info.conversationId,
    messageId: info.messageId.toString(),
    senderId: info.senderId,
    senderName: info.senderName,
    preview: info.body.slice(0, PREVIEW),
  });
