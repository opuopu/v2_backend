import { z } from 'zod';

const name = z.string().trim().min(1).max(120);

export const profileIdSchema = z.string().uuid();

export const createProfileBodySchema = z.object({ name });

export const updateProfileBodySchema = z
  .object({ name: name.optional(), isActive: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.isActive !== undefined, { message: 'Nothing to change' });

export const listProfilesQuerySchema = z.object({
  includeInactive: z.enum(['true', 'false']).optional(),
});

export type CreateProfileInput = z.infer<typeof createProfileBodySchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileBodySchema>;
