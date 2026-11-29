import type { Prisma } from '../../../generated/prisma/client';
import { canReadConversation } from '../../authz/rules';
import type { Actor, ConversationRef } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

export const NOT_FOUND = 'Conversation not found';

/**
 * Prisma filter for conversations that still exist for their members: groups and project groups.
 * Old one-to-one chats stay in the database but leave every list, count and event (ADR 0030).
 */
export const OPEN_CHAT = { type: { not: 'DIRECT' } } as const;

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
      members: { where: { leftAt: null }, select: { userId: true, role: true, addedById: true } },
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

/**
 * Current members who can receive events: active, not deleted. Blocked users are never named.
 * An old one-to-one chat has nobody to tell (ADR 0030).
 */
export const activeMemberIds = async (conversationId: string): Promise<string[]> => {
  const rows = await prisma.conversationMember.findMany({
    where: { conversationId, leftAt: null, user: { accountStatus: 'ACTIVE', deletedAt: null }, conversation: OPEN_CHAT },
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
};

/**
 * Takes people out of a group so that nothing of it is left on their side (ADR 0030, T-151): the
 * membership keeps `leftAt` (audit, and it stops access), and in the same transaction their stars on
 * the group's messages, their "deleted for me" rows, their stored notifications that name the group,
 * and their pin, mute and unread state are cleared. The messages they sent stay for the others.
 * "Exit group" does not use this. Returns the people who were still members.
 */
export const removeFromGroup = async (tx: Prisma.TransactionClient, conversationId: string, userIds: string[]): Promise<number> => {
  if (userIds.length === 0) return 0;
  const { count } = await tx.conversationMember.updateMany({
    where: { conversationId, userId: { in: userIds }, leftAt: null },
    data: { leftAt: new Date(), pinnedAt: null, mutedUntil: null, hiddenAt: null, unreadCount: 0, lastReadMessageId: null },
  });
  const forUsers = { userId: { in: userIds }, message: { conversationId } };
  await tx.messageStar.deleteMany({ where: forUsers });
  await tx.messageHidden.deleteMany({ where: forUsers });
  await tx.notification.deleteMany({
    where: { recipientId: { in: userIds }, payload: { path: ['conversationId'], equals: conversationId } },
  });
  return count;
};
