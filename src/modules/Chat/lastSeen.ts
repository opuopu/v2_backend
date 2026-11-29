import { prisma } from '../../lib/prisma';
import { broadcast } from '../../lib/realtime';
import { OPEN_CHAT } from '../Conversation/conversation.access';

// "Last seen" (ADR 0028, T-144). lastSeenAt is personal data: it leaves the server only through
// the presence of a conversation the reader is in, and only when both people show their last seen.

export const SEEN_EVERY_MS = 60_000;

/**
 * Records that the person is around. While online the write happens at most once a minute
 * (the condition is in the UPDATE, so parallel tabs cannot write twice). When a tab closes the
 * time is written at once and the people who share a group are told to reload presence (an open
 * contact card refreshes; ADR 0030 removed one-to-one chats); the event carries
 * no time, so privacy is applied when they read it.
 */
export const recordSeen = async (userId: string, closing: boolean): Promise<{ written: boolean }> => {
  const now = new Date();
  const where = closing
    ? { id: userId }
    : { id: userId, OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: new Date(now.getTime() - SEEN_EVERY_MS) } }] };
  const { count } = await prisma.user.updateMany({ where, data: { lastSeenAt: now } });
  if (closing && count === 1) {
    const partners = await prisma.conversationMember.findMany({
      where: {
        userId: { not: userId },
        leftAt: null,
        user: { accountStatus: 'ACTIVE', deletedAt: null },
        conversation: { ...OPEN_CHAT, members: { some: { userId, leftAt: null } } },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    await broadcast(
      partners.map((p) => p.userId),
      { type: 'presence', userId },
    );
  }
  return { written: count === 1 };
};

/**
 * Last seen times of the given members, for a reader who shares the conversation with them.
 * Empty when the reader hides their own; skips people who hide theirs, who are online, or the reader.
 */
export const lastSeenOf = async (readerId: string, memberIds: string[], online: string[]): Promise<Record<string, string>> => {
  const reader = await prisma.user.findUnique({ where: { id: readerId }, select: { showLastSeen: true } });
  if (!reader?.showLastSeen) return {};
  const ids = memberIds.filter((id) => id !== readerId && !online.includes(id));
  if (ids.length === 0) return {};
  const rows = await prisma.user.findMany({
    where: { id: { in: ids }, showLastSeen: true, lastSeenAt: { not: null } },
    select: { id: true, lastSeenAt: true },
  });
  return Object.fromEntries(rows.map((r) => [r.id, (r.lastSeenAt as Date).toISOString()]));
};
