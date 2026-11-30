import { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import { prisma } from '../../lib/prisma';
import { activeMemberIds } from '../Conversation/conversation.access';
import { publishChat } from './chatPublish';
import { messageSelect, toMessageView } from './message.view';

/**
 * A line the system writes into a conversation (a new issue on a project, for example). It is a
 * SYSTEM message: nobody can edit or delete it. The same clientId never makes a second line.
 * `senderId` is the person the line is about; they need not be a member.
 * `type: 'TEXT'` posts it as an ordinary message from `senderId` instead (ADR 0031: an update in the group).
 */
export const postSystemMessage = async (input: {
  conversationId: string;
  senderId: string;
  clientId: string;
  body: string;
  type?: 'SYSTEM' | 'TEXT';
}): Promise<{ posted: boolean; id?: bigint }> => {
  // ADR 0052: no group lines while chat is hidden.
  if (!config.chat_enabled) return { posted: false };
  let row;
  try {
    row = await prisma.$transaction(async (tx) => {
      const created = await tx.message.create({
        data: {
          conversationId: input.conversationId,
          senderId: input.senderId,
          type: input.type ?? 'SYSTEM',
          body: input.body,
          clientId: input.clientId,
        },
        select: messageSelect,
      });
      await tx.conversation.updateMany({
        where: { id: input.conversationId, OR: [{ lastMessageId: null }, { lastMessageId: { lt: created.id } }] },
        data: { lastMessageId: created.id, lastMessageAt: created.createdAt },
      });
      await tx.conversation.updateMany({ where: { id: input.conversationId, isArchived: true }, data: { isArchived: false } });
      await tx.conversationMember.updateMany({
        where: {
          conversationId: input.conversationId,
          leftAt: null,
          userId: { not: input.senderId },
          OR: [{ lastReadMessageId: null }, { lastReadMessageId: { lt: created.id } }],
        },
        data: { unreadCount: { increment: 1 } },
      });
      return created;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { posted: false };
    throw err;
  }
  await publishChat(await activeMemberIds(input.conversationId), {
    type: 'message',
    action: 'new',
    conversationId: input.conversationId,
    message: toMessageView(row),
  });
  return { posted: true, id: row.id };
};
