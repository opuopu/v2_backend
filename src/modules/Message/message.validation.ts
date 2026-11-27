import { z } from 'zod';
import { MAX_FILE_BYTES } from '../File/file.constant';
import { CHANGES_LIMIT, MESSAGE_MAX_LENGTH, PAGE_SIZE } from './message.constant';

const bigintId = z.string().regex(/^\d{1,18}$/, 'Invalid id');

const text = z
  .string()
  .max(MESSAGE_MAX_LENGTH)
  .refine((v) => v.trim().length > 0, { message: 'Write a message first' });

const mentionIds = z.array(z.string().uuid()).max(15);

export const MAX_ATTACHMENTS = 10;

const attachment = z.object({
  key: z.string().min(1).max(400),
  name: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(1).max(150),
  size: z.number().int().positive().max(MAX_FILE_BYTES, 'Files can be 25 MB at most'),
});

export const sendMessageBodySchema = z
  .object({
    clientId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid clientId'),
    body: text.optional(),
    replyToId: bigintId.optional(),
    mentionIds: mentionIds.default([]),
    attachments: z.array(attachment).max(MAX_ATTACHMENTS).default([]),
  })
  .refine((v) => v.body !== undefined || v.attachments.length > 0, { message: 'Write a message or attach a file' });

export const editMessageBodySchema = z.object({ body: text, mentionIds: mentionIds.default([]) });

export const REACTIONS = ['thumbs_up', 'heart', 'laugh', 'surprised', 'sad', 'check'] as const;
export const reactionBodySchema = z.object({ emoji: z.enum(REACTIONS) });
export const reactionQuerySchema = z.object({ emoji: z.enum(REACTIONS) });
export const messageIdSchema = bigintId;

export const listMessagesQuerySchema = z
  .object({
    before: bigintId.optional(),
    after: bigintId.optional(),
    around: bigintId.optional(),
    changedSince: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(CHANGES_LIMIT).default(PAGE_SIZE),
  })
  .refine(
    (q) => [q.before, q.after, q.around, q.changedSince].filter((v) => v !== undefined).length <= 1,
    { message: 'Use only one of before, after, around and changedSince' },
  );

export const markReadBodySchema = z.object({ messageId: bigintId.optional() });

export type EditMessageInput = z.infer<typeof editMessageBodySchema>;
export type AttachmentInput = z.infer<typeof attachment>;
export type SendMessageInput = z.infer<typeof sendMessageBodySchema>;
export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;
