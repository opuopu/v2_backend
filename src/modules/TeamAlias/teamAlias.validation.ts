import { z } from 'zod';

export const aliasIdSchema = z.string().uuid();

export const createAliasBodySchema = z.object({
  text: z.string().trim().min(1).max(200),
  teamId: z.string().uuid(),
});

export const updateAliasBodySchema = z.object({ teamId: z.string().uuid() });

export type CreateAliasInput = z.infer<typeof createAliasBodySchema>;
export type UpdateAliasInput = z.infer<typeof updateAliasBodySchema>;
