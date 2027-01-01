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

const on = z.enum(['1', 'true']).optional().transform((v) => v !== undefined);
const limit = (max: number, dflt: number) => z.coerce.number().int().min(1).max(max).default(dflt);

/** ADR 0048: the Profiles page list. */
export const manageQuerySchema = z.object({
  teamId: z.string().uuid().optional(),
  unassigned: on,
  noProjects: on,
  q: z.string().trim().min(1).max(120).optional(),
  cursor: z.string().max(400).optional(),
  /** ADR 0102 §19: a numbered page; `meta` then carries total and totalPage. */
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  limit: limit(100, 50),
});

/** ADR 0048: the profile log (My Team and the Profiles page). */
export const logQuerySchema = z.object({
  teamId: z.string().uuid().optional(),
  /** ADR 0148: a numbered page of the last PROFILE_LOG_DAYS days. */
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: limit(100, 20),
});

/** ADR 0048: bulk assign or move to a team. */
export const assignBodySchema = z.object({
  teamId: z.string().uuid(),
  profileIds: z.array(z.string().uuid()).min(1).max(500),
});

export type ManageQuery = z.infer<typeof manageQuerySchema>;
export type LogQuery = z.infer<typeof logQuerySchema>;
