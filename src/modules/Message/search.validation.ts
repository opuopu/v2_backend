import { z } from 'zod';

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const when = z
  .union([z.string().datetime({ offset: true }), dateOnly])
  .transform((v) => new Date(v))
  .refine((d) => !Number.isNaN(d.getTime()), { message: 'Invalid date' });

export const searchQuerySchema = z.object({
  q: z.string().trim().min(2).max(100),
  type: z.enum(['all', 'groups', 'people', 'messages']).default('all'),
  from: z.string().uuid().optional(),
  in: z.string().uuid().optional(),
  hasFile: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  mentionsMe: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  after: when.optional(),
  before: when.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type SearchQuery = z.infer<typeof searchQuerySchema>;
