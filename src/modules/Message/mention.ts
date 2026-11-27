import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { notify } from '../Notification/notification.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { activeMemberIds } from '../Conversation/conversation.access';

/** Mentions must name other active members of the same conversation. */
export const resolveMentions = async (conversationId: string, senderId: string, ids: string[]): Promise<string[]> => {
  const unique = [...new Set(ids)].filter((id) => id !== senderId);
  if (unique.length === 0) return [];
  const members = new Set(await activeMemberIds(conversationId));
  if (!unique.every((id) => members.has(id))) throw new AppError(400, 'You can only mention members of this chat');
  return unique;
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
