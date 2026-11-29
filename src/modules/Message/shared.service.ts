import type { Prisma } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { requireMember } from '../Conversation/conversation.access';
import { limitSearch } from './rateLimits';

export type SharedKind = 'media' | 'files' | 'links';

const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;
const MAX_LINKS_PER_MESSAGE = 5;

/** Web addresses written in a message. Punctuation that ends a sentence is not part of the address. */
export const linksIn = (body: string): string[] => {
  const found = (body.match(URL_PATTERN) ?? []).map((u) => u.replace(/[.,;:!?)\]}]+$/, ''));
  return [...new Set(found)].slice(0, MAX_LINKS_PER_MESSAGE);
};

const sender = { select: { id: true, fullName: true } } as const;

const mimeFilter = (kind: 'media' | 'files'): Prisma.MessageAttachmentWhereInput => {
  const media: Prisma.MessageAttachmentWhereInput = { OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }] };
  return kind === 'media' ? media : { NOT: media };
};

/**
 * Photos and videos, other files, or links shared in a chat, newest first, a page at a time.
 * Members only. Deleted messages and their files are never returned.
 */
export const listShared = async (actor: Actor, conversationId: string, kind: SharedKind, before: string | undefined, limit: number) => {
  await limitSearch(actor.id);
  await requireMember(actor, conversationId);
  const base: Prisma.MessageWhereInput = { conversationId, deletedAt: null, hiddenBy: { none: { userId: actor.id } }, type: { not: 'SYSTEM' }, ...(before ? { id: { lt: BigInt(before) } } : {}) };

  if (kind === 'links') {
    const rows = await prisma.message.findMany({
      where: { ...base, body: { contains: 'http', mode: 'insensitive' } },
      orderBy: { id: 'desc' },
      take: limit + 1,
      select: { id: true, body: true, createdAt: true, sender },
    });
    const page = rows.slice(0, limit);
    const items = page.flatMap((m) =>
      linksIn(m.body ?? '').map((url) => ({ messageId: m.id.toString(), createdAt: m.createdAt, sender: m.sender, url })),
    );
    return { items, nextBefore: rows.length > limit ? page[page.length - 1].id.toString() : null };
  }

  const filter = mimeFilter(kind);
  const rows = await prisma.message.findMany({
    where: { ...base, attachments: { some: filter } },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      createdAt: true,
      sender,
      attachments: { where: filter, orderBy: { createdAt: 'asc' }, select: { id: true, fileKey: true, name: true, mimeType: true, sizeBytes: true } },
    },
  });
  const page = rows.slice(0, limit);
  const items = page.flatMap((m) =>
    m.attachments.map((a) => ({
      messageId: m.id.toString(),
      createdAt: m.createdAt,
      sender: m.sender,
      attachment: { id: a.id, key: a.fileKey, name: a.name, mimeType: a.mimeType, size: a.sizeBytes },
    })),
  );
  return { items, nextBefore: rows.length > limit ? page[page.length - 1].id.toString() : null };
};
