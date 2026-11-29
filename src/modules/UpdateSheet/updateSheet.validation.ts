import { z } from 'zod';
import { stripTags } from '../../lib/sanitize';
import { paginationQuery } from '../../utils/pagination';
import { MESSAGE_MAX_CHARACTERS, RESTRICTED_WORDS } from './updateSheet.constant';

const UPDATE_TO = [
  'ORDER_PAGE_UPDATE',
  'INBOX_PAGE_UPDATE',
  'DELIVERY',
  'INBOX_AND_ORDER_PAGE_UPDATE',
  'UPWORK_INBOX',
  'REVIEW_RESPONSE',
] as const;

export const entryIdSchema = z.string().uuid();

/** Text of an HTML message without tags, used for the length and restricted-word checks. */
export const plainText = (html: string): string => stripTags(html).replace(/\s+/g, ' ').trim();

export const findRestrictedWord = (html: string): string | null => {
  const text = plainText(html).toLowerCase();
  return RESTRICTED_WORDS.find((w) => text.includes(w)) ?? null;
}

const entryFields = {
  profileId: z.string().uuid(),
  clientName: z.string().trim().min(1).max(200),
  orderNumber: z.string().trim().min(1).max(100),
  // An S3 key from POST /files/upload-url with purpose UPDATE_SHEET_ATTACHMENT.
  attachments: z.string().trim().min(1).max(400).optional(),
  opsComment: z.string().trim().max(5000).optional(),
  salesComment: z.string().trim().max(5000).optional(),
  updateTo: z.enum(UPDATE_TO),
  message: z
    .string()
    .trim()
    .min(1, 'Please write your message here')
    .max(50_000)
    .refine((v) => plainText(v).length <= MESSAGE_MAX_CHARACTERS, `Message cannot exceed ${MESSAGE_MAX_CHARACTERS} characters`)
    .refine((v) => findRestrictedWord(v) === null, 'Message contains a word that is not allowed'),
};

export const entryBodySchema = z.object(entryFields).refine((d) => d.updateTo !== 'DELIVERY' || !!d.attachments, {
  message: 'Please add an attachment for a DELIVERY update',
  path: ['attachments'],
});

export const markSentBodySchema = z.object({ reference: z.string().trim().min(1).max(500) });
export const salesNoteBodySchema = z.object({ note: z.string().trim().min(1).max(5000) });
export const commentBodySchema = z.object({ content: z.string().trim().min(1).max(5000) });

const date = z
  .string()
  .trim()
  .refine((v) => v === 'All' || !Number.isNaN(Date.parse(v)), 'Not a valid date');

const profileIds = z
  .union([z.string(), z.array(z.string())])
  .transform((v) =>
    (Array.isArray(v) ? v : [v])
      .flatMap((s) => s.split(','))
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .refine((ids) => ids.includes('All') || ids.every((id) => z.string().uuid().safeParse(id).success), 'Bad profile id');

export const listEntriesQuerySchema = paginationQuery.extend({
  profileId: profileIds.optional(),
  updateTo: z.enum([...UPDATE_TO, 'All']).optional(),
  clientName: z.string().trim().max(200).optional(),
  orderNumber: z.string().trim().max(100).optional(),
  tl: z.enum(['tlChecked', 'notTlCheck', 'All']).default('All'),
  done: z.enum(['done', 'notDone', 'concern', 'All']).default('All'),
  createdFrom: date.optional(),
  createdTo: date.optional(),
  sentFrom: date.optional(),
  sentTo: date.optional(),
  serviceLineId: z.string().uuid().or(z.literal('All')).optional(),
});

// ───────────── Two-way updates (ADR 0026) ─────────────

/** Operation answers: the update text for the client, under the same rules as a new entry. */
export const answerBodySchema = z.object({
  message: entryFields.message,
  attachments: entryFields.attachments,
});

export const sentBodySchema = z.object({ reference: z.string().trim().max(500).optional() });

export const needsChangeBodySchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say what needs to change')
    .max(300)
    .refine((v) => !/[\r\n]/.test(v), 'Keep the reason to one line'),
});

export const inboxQuerySchema = z.object({
  tab: z.enum(['open', 'others', 'done']).default('open'),
  kind: z.enum(['all', 'update', 'issue']).default('all'),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/** T-139: the My Work reply box. Into the group as a reply to the card, or an UpdateActivity comment. */
export const replyBodySchema = z.object({
  body: z.string().trim().min(1, 'Write a message first').max(4000),
  clientId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid clientId').refine((v) => !v.startsWith('fwd-'), 'Invalid clientId'),
});

export type ReplyBody = z.infer<typeof replyBodySchema>;
export type AnswerBody = z.infer<typeof answerBodySchema>;
export type InboxQuery = z.infer<typeof inboxQuerySchema>;
export type EntryBody = z.infer<typeof entryBodySchema>;
export type ListEntriesQuery = z.infer<typeof listEntriesQuerySchema>;

// ADR 0031: client meetings on an update thread. The time is an ISO instant; the screen picks it in Asia/Dhaka.
const meetingNote = z
  .string()
  .trim()
  .max(300)
  .refine((v) => !/[\r\n]/.test(v), 'The note is one line')
  .optional();

export const meetingCreateSchema = z.object({
  scheduledAt: z.string().datetime({ offset: true }),
  note: meetingNote,
});

export const meetingChangeSchema = z.union([
  z.object({ scheduledAt: z.string().datetime({ offset: true }), note: meetingNote }),
  z.object({ cancel: z.literal(true) }),
]);

export const meetingListQuerySchema = z.object({
  updateId: z.string().uuid().optional(),
});

export type MeetingCreateBody = z.infer<typeof meetingCreateSchema>;
export type MeetingChangeBody = z.infer<typeof meetingChangeSchema>;
