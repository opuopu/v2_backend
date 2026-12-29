import { z } from 'zod';
import { MAX_FILE_BYTES, MAX_FILE_TEXT } from '../File/file.constant';

// ADR 0123: BDT's one-way Send update. Files are uploaded first through POST /files/upload-url with purpose BDT_UPDATE_FILE.

export const bdtFileSchema = z.object({
  key: z.string().min(1).max(500),
  name: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(150),
  size: z.number().int().positive().max(MAX_FILE_BYTES, MAX_FILE_TEXT),
});

/** ADR 0133: a titled link (Google Drive, Dropbox or any web page). Only http and https. */
const isWebLink = (v: string): boolean => {
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname && !/\s/.test(v);
  } catch {
    return false;
  }
};
export const bdtLinkSchema = z.object({
  title: z.string().trim().max(80).optional().default(''),
  url: z.string().trim().max(2000).refine(isWebLink, 'Paste the full link, starting with https://'),
});

export const sendBodySchema = z
  .object({
    kind: z.enum(['UPDATE', 'DELIVERY']),
    profileId: z.string().uuid('Pick a profile from the list'),
    clientName: z.string().trim().min(1, 'Write the client name').max(200),
    // The Order ID is optional; an update without one is saved with an empty Order ID.
    orderRef: z.string().trim().max(100).optional().default(''),
    amount: z.number().nonnegative('The amount cannot be negative').max(10_000_000).nullable().optional(),
    message: z.string().trim().min(1, 'Write the message').max(5000),
    file: bdtFileSchema.nullable().optional(),
    links: z.array(bdtLinkSchema).max(10, 'Add at most 10 links').optional().default([]),
  })
  .strict();

export const markSentBodySchema = z
  .object({
    proof: bdtFileSchema,
    note: z.string().trim().max(1000).optional(),
  })
  .strict();

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31')
  .optional()
  .transform((v) => v || undefined);

/** ADR 0124, 0125: GET /bdt-updates, the one list for the Super Admin, BDT and the profile holders. */
export const allQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(30),
  from: day,
  to: day,
  q: z.string().trim().max(100).optional().default(''),
  profileId: z.string().uuid().optional().or(z.literal('').transform(() => undefined)),
  status: z.enum(['ALL', 'WIP', 'SENT', 'DELIVERED']).optional().default('ALL'),
  kind: z.enum(['UPDATE', 'DELIVERY']).optional().or(z.literal('').transform(() => undefined)),
});

export const profilesQuerySchema = z.object({ q: z.string().max(100).optional().default('') });

export type AllQuery = z.infer<typeof allQuerySchema>;
export type SendBody = z.infer<typeof sendBodySchema>;
export type MarkSentBody = z.infer<typeof markSentBodySchema>;
export type BdtFile = z.infer<typeof bdtFileSchema>;
export type BdtLink = { title: string; url: string };
