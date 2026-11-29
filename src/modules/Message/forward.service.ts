import { canSendMessage } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { copyObject, deleteObject } from '../../lib/storage';
import { requireMember } from '../Conversation/conversation.access';
import { buildKey } from '../File/file.service';
import { sendMessage } from './message.service';
import { loadFor } from './messageAction.service';
import { limitActions } from './rateLimits';
import { FORWARD_PREFIX, type AttachmentInput, type ForwardInput } from './message.validation';

const FORBIDDEN = 'You are not allowed to do this';

export type ForwardResult = { conversationId: string; ok: boolean; messageId?: string; error?: string };

/**
 * Sends a copy of a message to up to 5 chats the caller is in. The caller must be able to read the
 * source and write to every target; if any target is refused nothing is sent. Files are copied to new
 * keys owned by the caller, so the copy lives on if the original is deleted and every chat's
 * members can open it. A retry with the same clientId sends nothing twice.
 */
export const forwardMessage = async (actor: Actor, id: string, input: ForwardInput): Promise<{ results: ForwardResult[] }> => {
  await limitActions(actor.id);
  const { row } = await loadFor(actor, id);
  if (row.deletedAt) throw new AppError(409, 'This message was deleted');
  if (row.type === 'SYSTEM') throw new AppError(403, FORBIDDEN);

  const targets = [...new Set(input.conversationIds)];
  // Refuse the whole request before anything is sent or copied.
  for (const target of targets) {
    const { ref } = await requireMember(actor, target);
    if (!canSendMessage(actor, ref)) throw new AppError(403, FORBIDDEN);
  }

  const results: ForwardResult[] = [];
  for (const target of targets) {
    const clientId = `${FORWARD_PREFIX}${input.clientId}-${target.slice(0, 8)}`;
    const copied: string[] = [];
    try {
      const sentBefore = await prisma.message.findUnique({ where: { senderId_clientId: { senderId: actor.id, clientId } }, select: { id: true } });
      const attachments: AttachmentInput[] = [];
      if (!sentBefore) {
        for (const a of row.attachments) {
          const key = buildKey('CHAT_ATTACHMENT', actor.id, a.name);
          await copyObject(a.fileKey, key).catch(() => {
            throw new AppError(502, 'A file could not be copied');
          });
          copied.push(key);
          attachments.push({ key, name: a.name, mimeType: a.mimeType, size: a.sizeBytes });
        }
      }
      const { message } = await sendMessage(actor, target, { clientId, ...(row.body ? { body: row.body } : {}), mentionIds: [], mentionAll: false, attachments });
      results.push({ conversationId: target, ok: true, messageId: message.id });
    } catch (err) {
      // Copies that never became part of a message are removed again.
      await Promise.all(copied.map((k) => deleteObject(k).catch(() => undefined)));
      results.push({ conversationId: target, ok: false, error: err instanceof AppError ? err.message : 'Could not forward' });
    }
  }
  return { results };
};
