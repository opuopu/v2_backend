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

export const addTeamMemberBodySchema = z.object({
  fullName: z.string().trim().min(1).max(200),
  email: z.string().trim().toLowerCase().email().max(254),
  employeeId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    // Login reads a value with @ as an email; deleted-<id> is kept for purged accounts.
    .refine((v) => !v.includes('@'), 'Employee ID cannot contain @')
    .refine((v) => !v.toLowerCase().startsWith('deleted-'), 'This employee ID is reserved'),
  designationId: z.string().uuid().nullish(),
});

export type AddTeamMemberInput = z.infer<typeof addTeamMemberBodySchema>;
