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

export type EntryBody = z.infer<typeof entryBodySchema>;
export type ListEntriesQuery = z.infer<typeof listEntriesQuerySchema>;
