import { z } from 'zod';

const id = z.string().uuid();
const position = z.enum(['HEAD', 'DEPUTY', 'MEMBER', 'MANAGER']);

export const membershipIdSchema = id;

export const addMemberBodySchema = z.object({
  userId: id,
  unitId: id,
  position,
  designationId: id,
});

export const changePositionBodySchema = z.object({ position });

export const moveMemberBodySchema = z.object({ unitId: id });

export const candidateQuerySchema = z.object({ q: z.string().trim().min(2).max(80) });

export type AddMemberInput = z.infer<typeof addMemberBodySchema>;
export type ChangePositionInput = z.infer<typeof changePositionBodySchema>;
export type MoveMemberInput = z.infer<typeof moveMemberBodySchema>;
