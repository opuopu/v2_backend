import AppError from '../../errors/AppError';
import type { Actor } from '../../authz/types';
import { headObject } from '../../lib/storage';
import { prisma } from '../../lib/prisma';
import { FILE_PURPOSES } from '../File/file.constant';
import { parseKey, registerDownloadCheck } from '../File/file.service';
import type { AttachmentInput } from './message.validation';

/**
 * Checks files the sender wants to attach: the key must be one of their own chat uploads, the
 * type must be allowed, nothing may be attached twice, and S3 must really hold a file of the
 * declared size. Names are cleaned so they cannot carry path characters.
 */
export const checkAttachments = async (actor: Actor, files: AttachmentInput[]): Promise<AttachmentInput[]> => {
  if (files.length === 0) return [];
  const keys = files.map((f) => f.key);
  if (new Set(keys).size !== keys.length) throw new AppError(400, 'The same file is attached twice');

  const allowed: readonly string[] = FILE_PURPOSES.CHAT_ATTACHMENT;
  for (const f of files) {
    const parsed = parseKey(f.key);
    if (!parsed || parsed.purpose !== 'CHAT_ATTACHMENT' || parsed.uploaderId !== actor.id) {
      throw new AppError(400, 'You can only attach your own uploads');
    }
    if (!allowed.includes(f.mimeType)) throw new AppError(400, 'This file type is not allowed');
  }
  if ((await prisma.messageAttachment.count({ where: { fileKey: { in: keys } } })) > 0) {
    throw new AppError(409, 'A file was already sent');
  }
  const found = await Promise.all(files.map((f) => headObject(f.key)));
  files.forEach((f, i) => {
    const stored = found[i];
    if (!stored) throw new AppError(400, 'A file was not uploaded');
    if (stored.size !== f.size) throw new AppError(400, 'A file does not match what was uploaded');
    if (stored.contentType && stored.contentType !== f.mimeType) throw new AppError(400, 'A file does not match what was uploaded');
  });
  return files.map((f) => ({ ...f, name: [...f.name].map((ch) => (ch === '/' || ch === '\\' || ch.charCodeAt(0) < 32 ? '_' : ch)).join('') }));
};

// Who may open a chat file: the uploader until it is sent; after that, current members of the
// conversation it was sent in, unless the message was deleted or the chat is an old one-to-one chat (ADR 0030). Super Admin gets no exception (CHAT-18).
registerDownloadCheck('CHAT_ATTACHMENT', async (actor, file) => {
  const attached = await prisma.messageAttachment.findFirst({
    where: { fileKey: file.key },
    select: { message: { select: { deletedAt: true, conversationId: true, conversation: { select: { type: true } } } } },
  });
  if (!attached) return actor.id === file.uploaderId;
  // A file of an old one-to-one chat is gone for everyone, like the chat itself (ADR 0030).
  if (attached.message.conversation.type === 'DIRECT') throw new AppError(404, 'File not found');
  if (attached.message.deletedAt) return false;
  const member = await prisma.conversationMember.findFirst({
    where: { conversationId: attached.message.conversationId, userId: actor.id, leftAt: null },
    select: { id: true },
  });
  return member !== null && actor.accountStatus === 'ACTIVE';
});
