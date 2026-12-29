import { z } from 'zod';
import { officialEmail } from '../../utils/officialEmail';

export const userIdSchema = z.string().uuid();

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');

export const listUsersQuerySchema = z.object({
  q: z.string().trim().min(1).max(80).optional(),
  status: z.enum(['ACTIVE', 'BLOCKED']).optional(),
  deleted: flag.optional(),
  // ADR 0098: people of this unit and everything below it.
  unitId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

export const addTeamMemberBodySchema = z.object({
  fullName: z.string().trim().min(1).max(200),
  // ADR 0099: optional. An empty box counts as none.
  email: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), officialEmail.nullish()),
  employeeId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    // Login reads a value with @ as an email; deleted-<id> is kept for purged accounts.
    .refine((v) => !v.includes('@'), 'Employee ID cannot contain @')
    .refine((v) => !v.toLowerCase().startsWith('deleted-'), 'This employee ID is reserved'),
  designationId: z.string().uuid().nullish(),
  /** ADR 0099: add the person as the unit's leader straight away (MANAGER on BDT). */
  position: z.enum(['MEMBER', 'HEAD', 'MANAGER']).default('MEMBER'),
  /** ADR 0117: Super Admin only. The ID or email belongs to a deleted account: permanently delete it first. */
  replaceDeleted: z.boolean().optional(),
});

/** ADR 0102 §18: a person's name is the only thing edited here. */
export const renameUserBodySchema = z.object({ fullName: z.string().transform((v) => v.trim().replace(/\s+/g, ' ')).pipe(z.string().min(1, 'Write the name.').max(200)) }).strict();

export type AddTeamMemberInput = z.infer<typeof addTeamMemberBodySchema>;
