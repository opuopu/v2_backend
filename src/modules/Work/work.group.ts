import { prisma } from '../../lib/prisma';
import { postSystemMessage } from '../Message/systemMessage';

const CHAT_MAX = 4000;

/**
 * Work updates still go to the project chat group as plain messages (ADR 0031, kept). Never throws. T-338: a message
 * held for QC goes there only when QC passes, since the group includes Sales.
 */
export const postToGroup = async (projectId: string, authorId: string, itemId: string, text: string) => {
  try {
    const group = await prisma.conversation.findFirst({ where: { type: 'PROJECT', projectId }, select: { id: true } });
    const body = text.trim().slice(0, CHAT_MAX);
    if (!group || !body) return;
    await postSystemMessage({ conversationId: group.id, senderId: authorId, clientId: `work-${itemId}`, body, type: 'TEXT' });
  } catch (err) {
    console.error('Posting the work update in the group failed', itemId, (err as Error).message);
  }
};
