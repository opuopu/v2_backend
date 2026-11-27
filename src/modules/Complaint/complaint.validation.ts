import { z } from 'zod';
import { plainText } from '../UpdateSheet/updateSheet.validation';
import { paginationQuery } from '../../utils/pagination';

export const COMPLAINT_MAX_CHARACTERS = 2500;
const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
const STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED'] as const;

export const complaintIdSchema = z.string().uuid();
export const userIdSchema = z.string().uuid();

export const createComplaintBodySchema = z.object({
  subject: z.string().trim().min(1, 'Subject is required').max(200),
  priority: z.enum(PRIORITIES),
  message: z
    .string()
    .trim()
    .min(1, 'Please write your message here')
    .max(50_000)
    .refine((v) => plainText(v).length <= COMPLAINT_MAX_CHARACTERS, `Message cannot exceed ${COMPLAINT_MAX_CHARACTERS} characters`),
  // S3 keys from POST /files/upload-url with purpose COMPLAINT_DOC.
  supportingDocs: z.array(z.string().trim().min(1).max(400)).max(10).default([]),
});

export const changeStatusBodySchema = z.object({ status: z.enum(STATUSES) });

const multi = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]))
    .transform((v) => v.filter((x): x is T => (values as readonly string[]).includes(x)));

export const listComplaintsQuerySchema = paginationQuery.extend({
  status: multi(STATUSES),
  priority: multi(PRIORITIES),
});

export type CreateComplaintInput = z.infer<typeof createComplaintBodySchema>;
export type ListComplaintsQuery = z.infer<typeof listComplaintsQuerySchema>;
export type ComplaintStatusValue = (typeof STATUSES)[number];
