import { z } from 'zod';
import { AVATAR_MAX_BYTES, MAX_FILE_BYTES, SENT_PROOF_MAX_BYTES, PURPOSE_NAMES } from './file.constant';

export const uploadUrlBodySchema = z.object({
  purpose: z.enum(PURPOSE_NAMES),
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(150),
  size: z.number().int().positive().max(MAX_FILE_BYTES, 'Files can be 25 MB at most'),
}).refine((b) => b.purpose !== 'AVATAR' || b.size <= AVATAR_MAX_BYTES, { path: ['size'], message: 'Photos can be 2 MB at most' })
  .refine((b) => b.purpose !== 'SENT_PROOF' || b.size <= SENT_PROOF_MAX_BYTES, { path: ['size'], message: 'The proof can be 3 MB at most' });

export const downloadUrlQuerySchema = z.object({
  key: z.string().min(1).max(400),
});

export type UploadUrlBody = z.infer<typeof uploadUrlBodySchema>;
