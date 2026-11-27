import { canReadConversation } from '../../authz/rules';
import type { Actor, ConversationRef } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

export const NOT_FOUND = 'Conversation not found';

export type LoadedConversation = {
  conversation: {
    id: string;
    type: 'GROUP' | 'DIRECT' | 'PROJECT';
    name: string | null;
    isArchived: boolean;
    createdById: string;
  };
  ref: ConversationRef;
};

/** The conversation and its current members, or null when it does not exist. */
export const loadConversation = async (id: string): Promise<LoadedConversation | null> => {
  const conversation = await prisma.conversation.findUnique({
    where: { id },
    select: {
      id: true,
      type: true,
      name: true,
      isArchived: true,
      createdById: true,
      members: { where: { leftAt: null }, select: { userId: true, role: true } },
    },
  });
  if (!conversation) return null;
  const { members, ...rest } = conversation;
  return { conversation: rest, ref: { type: rest.type, members } };
};

/**
 * Only current members can see a conversation. Everyone else, a removed member, a blocked user
 * or a Super Admin, gets the same "not found" answer (CHAT-18).
 */
export const requireMember = async (actor: Actor, id: string): Promise<LoadedConversation> => {
  const loaded = await loadConversation(id);
  if (!loaded || !canReadConversation(actor, loaded.ref)) throw new AppError(404, NOT_FOUND);
  return loaded;
};

/** Current members who can receive events: active, not deleted. Blocked users are never named. */
export const activeMemberIds = async (conversationId: string): Promise<string[]> => {
  const rows = await prisma.conversationMember.findMany({
    where: { conversationId, leftAt: null, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
};
