import { canDeleteMessage, canEditMessage, canPinMessage, canReactToMessage } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { activeMemberIds, requireMember, type LoadedConversation } from '../Conversation/conversation.access';
import { publishChat } from './chatPublish';
import { limitActions } from './rateLimits';
import { MAX_PINS } from './message.constant';
import { notifyMentions, resolveMentions } from './mention';
import type { EditMessageInput } from './message.validation';
import { messageSelect, toMessageView, type MessageRow } from './message.view';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Message not found';

/** The message and the caller's membership. A non-member gets the same 404 as a missing message. */
export const loadFor = async (actor: Actor, id: string): Promise<{ ctx: LoadedConversation; row: MessageRow }> => {
  const row = await fetchRow(BigInt(id));
  if (!row) throw new AppError(404, NOT_FOUND);
  const ctx = await requireMember(actor, row.conversationId).catch(() => {
    throw new AppError(404, NOT_FOUND);
  });
  return { ctx, row };
};

const fetchRow = (id: bigint) => prisma.message.findUnique({ where: { id }, select: messageSelect });

const viewOf = async (id: bigint) => toMessageView(await prisma.message.findUniqueOrThrow({ where: { id }, select: messageSelect }));

const publishMessage = async (conversationId: string, action: 'edited' | 'deleted', message: unknown) =>
  publishChat(await activeMemberIds(conversationId), { type: 'message', action, conversationId, message });

export const editMessage = async (actor: Actor, id: string, input: EditMessageInput) => {
  await limitActions(actor.id);
  const { ctx, row } = await loadFor(actor, id);
  if (row.type === 'SYSTEM' || !canEditMessage(actor, ctx.ref, { senderId: row.senderId })) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt) throw new AppError(409, 'This message was deleted');
  if (row.body === input.body) return toMessageView(row);

  const mentionIds = await resolveMentions(row.conversationId, actor.id, input.mentionIds);
  const added = mentionIds.filter((m) => !row.mentionIds.includes(m));
  let publishMentions: () => Promise<void> = async () => undefined;

  await prisma.$transaction(async (tx) => {
    // The text before the edit is kept for 90 days.
    if (row.body !== null) await tx.messageEdit.create({ data: { messageId: row.id, body: row.body } });
    await tx.message.update({ where: { id: row.id }, data: { body: input.body, editedAt: new Date(), mentionIds } });
    if (added.length > 0) {
      const sender = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { fullName: true } });
      const n = await notifyMentions(tx, added, {
        conversationId: row.conversationId,
        messageId: row.id,
        senderId: actor.id,
        senderName: sender.fullName,
        body: input.body,
      });
      publishMentions = n.publish;
    }
  });
  const message = await viewOf(row.id);
  await publishMentions();
  await publishMessage(row.conversationId, 'edited', message);
  return message;
};

export const deleteMessage = async (actor: Actor, id: string) => {
  await limitActions(actor.id);
  const { ctx, row } = await loadFor(actor, id);
  if (row.type === 'SYSTEM' || !canDeleteMessage(actor, ctx.ref, { senderId: row.senderId })) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt) return toMessageView(row);

  await prisma.$transaction(async (tx) => {
    // The original text moves to the restricted edit record, erased after 90 days by the clean-up job.
    if (row.body !== null) await tx.messageEdit.create({ data: { messageId: row.id, body: row.body } });
    await tx.messagePin.deleteMany({ where: { messageId: row.id } });
    await tx.message.update({
      where: { id: row.id },
      data: { deletedAt: new Date(), deletedById: actor.id, body: null, mentionIds: [] },
    });
  });
  const message = await viewOf(row.id);
  await publishMessage(row.conversationId, 'deleted', message);
  return message;
};

/**
 * "Delete for me": hides messages from the caller's own view only. Every message must be in a chat the
 * caller belongs to (otherwise 404, as for any message). Repeating it changes nothing. Nobody else is told;
 * only the caller's own other tabs get an event, so they drop the messages too.
 */
export const hideMessages = async (actor: Actor, ids: string[]) => {
  await limitActions(actor.id);
  const unique = [...new Set(ids)];
  const rows = await Promise.all(unique.map((id) => loadFor(actor, id)));
  await prisma.messageHidden.createMany({ data: rows.map(({ row }) => ({ messageId: row.id, userId: actor.id })), skipDuplicates: true });
  const byConversation = new Map<string, string[]>();
  for (const { row } of rows) byConversation.set(row.conversationId, [...(byConversation.get(row.conversationId) ?? []), row.id.toString()]);
  for (const [conversationId, messageIds] of byConversation) {
    await publishChat([actor.id], { type: 'hidden', conversationId, messageIds });
  }
  return { messageIds: unique };
};

export const addReaction = async (actor: Actor, id: string, emoji: string) => {
  await limitActions(actor.id);
  const { ctx, row } = await loadFor(actor, id);
  if (!canReactToMessage(actor, ctx.ref)) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt) throw new AppError(409, 'This message was deleted');
  await prisma.messageReaction.createMany({ data: [{ messageId: row.id, userId: actor.id, emoji }], skipDuplicates: true });
  await publishChat(await activeMemberIds(row.conversationId), {
    type: 'reaction',
    conversationId: row.conversationId,
    messageId: row.id.toString(),
    userId: actor.id,
    emoji,
    active: true,
  });
  return { messageId: row.id.toString(), reactions: (await viewOf(row.id)).reactions };
};

export const removeReaction = async (actor: Actor, id: string, emoji: string) => {
  await limitActions(actor.id);
  const { ctx, row } = await loadFor(actor, id);
  if (!canReactToMessage(actor, ctx.ref)) throw new AppError(403, FORBIDDEN);
  const { count } = await prisma.messageReaction.deleteMany({ where: { messageId: row.id, userId: actor.id, emoji } });
  if (count > 0) {
    await publishChat(await activeMemberIds(row.conversationId), {
      type: 'reaction',
      conversationId: row.conversationId,
      messageId: row.id.toString(),
      userId: actor.id,
      emoji,
      active: false,
    });
  }
  return { messageId: row.id.toString(), reactions: (await viewOf(row.id)).reactions };
};

export const pinMessage = async (actor: Actor, id: string) => {
  await limitActions(actor.id);
  const { ctx, row } = await loadFor(actor, id);
  if (!canPinMessage(actor, ctx.ref)) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt) throw new AppError(409, 'This message was deleted');
  if (row.pin) return toMessageView(row);

  await prisma.$transaction(async (tx) => {
    // Lock the conversation so two pins cannot both pass the limit.
    await tx.$queryRaw`SELECT id FROM conversations WHERE id = ${row.conversationId}::uuid FOR UPDATE`;
    const pins = await tx.messagePin.count({ where: { conversationId: row.conversationId } });
    if (pins >= MAX_PINS) throw new AppError(409, `A chat can have up to ${MAX_PINS} pinned messages`);
    await tx.messagePin.create({ data: { conversationId: row.conversationId, messageId: row.id, pinnedById: actor.id } });
  });
  await publishChat(await activeMemberIds(row.conversationId), {
    type: 'pin',
    conversationId: row.conversationId,
    messageId: row.id.toString(),
    pinned: true,
    pinnedById: actor.id,
  });
  return viewOf(row.id);
};

export const unpinMessage = async (actor: Actor, id: string) => {
  await limitActions(actor.id);
  const { ctx, row } = await loadFor(actor, id);
  if (!canPinMessage(actor, ctx.ref)) throw new AppError(403, FORBIDDEN);
  const { count } = await prisma.messagePin.deleteMany({ where: { messageId: row.id } });
  if (count > 0) {
    await publishChat(await activeMemberIds(row.conversationId), {
      type: 'pin',
      conversationId: row.conversationId,
      messageId: row.id.toString(),
      pinned: false,
      pinnedById: actor.id,
    });
  }
  return viewOf(row.id);
};

const MAX_VERSIONS = 100;

/**
 * Every version of a message, newest first: the current text, then the earlier ones. Each version carries
 * the time it was written. Members only, and a deleted message shows no history.
 */
export const listEdits = async (actor: Actor, id: string) => {
  await limitActions(actor.id);
  const { row } = await loadFor(actor, id);
  if (row.deletedAt || row.type === 'SYSTEM' || row.body === null) return { versions: [] };
  // Each saved row holds the text that was replaced, and when it was replaced. Edits older than 90 days are erased.
  const edits = await prisma.messageEdit.findMany({
    where: { messageId: row.id },
    orderBy: { editedAt: 'asc' },
    take: MAX_VERSIONS,
    select: { body: true, editedAt: true },
  });
  if (edits.length === 0) return { versions: [] };
  const versions = edits.map((e, i) => ({ body: e.body, at: i === 0 ? row.createdAt : edits[i - 1].editedAt }));
  versions.push({ body: row.body, at: edits[edits.length - 1].editedAt });
  return { versions: versions.reverse().map((v, i) => ({ body: v.body, at: v.at, current: i === 0 })) };
};

/** Pinned messages of a conversation, newest pin first. Members only. */
export const listPins = async (actor: Actor, conversationId: string) => {
  await requireMember(actor, conversationId);
  const rows = await prisma.message.findMany({
    // A pinned message the caller hid ("Delete for me") is left out of their pins (ADR 0028).
    where: { conversationId, pin: { isNot: null }, deletedAt: null, hiddenBy: { none: { userId: actor.id } } },
    orderBy: { pin: { createdAt: 'desc' } },
    select: messageSelect,
  });
  return rows.map(toMessageView);
};
