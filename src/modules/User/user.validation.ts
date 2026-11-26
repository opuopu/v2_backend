import { z } from 'zod';

export const userIdSchema = z.string().uuid();

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');

export const listUsersQuerySchema = z.object({
  q: z.string().trim().min(1).max(80).optional(),
  status: z.enum(['ACTIVE', 'BLOCKED']).optional(),
  deleted: flag.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
