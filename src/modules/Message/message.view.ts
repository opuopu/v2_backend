import type { Prisma } from '../../../generated/prisma/client';

export const messageSelect = {
  id: true,
  conversationId: true,
  senderId: true,
  sender: { select: { id: true, fullName: true, employeeId: true } },
  type: true,
  body: true,
  replyToId: true,
  mentionIds: true,
  clientId: true,
  editedAt: true,
  deletedAt: true,
  deletedById: true,
  createdAt: true,
  replyTo: { select: { id: true, body: true, deletedAt: true, sender: { select: { id: true, fullName: true } } } },
  reactions: { select: { emoji: true, userId: true }, orderBy: { createdAt: 'asc' as const } },
  pin: { select: { pinnedById: true, createdAt: true } },
  attachments: { select: { id: true, fileKey: true, name: true, mimeType: true, sizeBytes: true }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.MessageSelect;

export type MessageRow = Prisma.MessageGetPayload<{ select: typeof messageSelect }>;

const PREVIEW_LENGTH = 200;

/** Reactions grouped by emoji, in the order they first appeared. */
const groupReactions = (rows: { emoji: string; userId: string }[]) => {
  const byEmoji = new Map<string, string[]>();
  for (const r of rows) byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.userId]);
  return [...byEmoji].map(([emoji, userIds]) => ({ emoji, count: userIds.length, userIds }));
};

/** What readers see. A deleted message never leaks its text. */
export const toMessageView = (m: MessageRow) => ({
  id: m.id.toString(),
  conversationId: m.conversationId,
  sender: m.sender,
  type: m.type,
  body: m.deletedAt ? null : m.body,
  replyToId: m.replyToId === null ? null : m.replyToId.toString(),
  // The quoted preview uses the original's current text, or "deleted".
  replyTo: m.replyTo
    ? {
        id: m.replyTo.id.toString(),
        sender: m.replyTo.sender,
        deleted: m.replyTo.deletedAt !== null,
        body: m.replyTo.deletedAt ? null : (m.replyTo.body ?? '').slice(0, PREVIEW_LENGTH),
      }
    : null,
  mentionIds: m.deletedAt ? [] : m.mentionIds,
  clientId: m.clientId,
  forwarded: m.clientId.startsWith('fwd-'),
  editedAt: m.editedAt,
  deleted: m.deletedAt !== null,
  deletedAt: m.deletedAt,
  deletedById: m.deletedById,
  deletedByAdmin: m.deletedById !== null && m.deletedById !== m.senderId,
  reactions: m.deletedAt ? [] : groupReactions(m.reactions),
  pinned: m.pin !== null && !m.deletedAt,
  attachments: m.deletedAt
    ? []
    : m.attachments.map((a) => ({ id: a.id, key: a.fileKey, name: a.name, mimeType: a.mimeType, size: a.sizeBytes })),
  createdAt: m.createdAt,
});

export type MessageView = ReturnType<typeof toMessageView>;
