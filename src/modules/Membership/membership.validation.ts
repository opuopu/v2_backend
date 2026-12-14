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

// `teamId` (optional): picking that team's Lead, so its own members are offered too.
export const candidateQuerySchema = z.object({ q: z.string().trim().min(2).max(80), teamId: z.string().uuid().optional() });

export type AddMemberInput = z.infer<typeof addMemberBodySchema>;
export type ChangePositionInput = z.infer<typeof changePositionBodySchema>;
export type MoveMemberInput = z.infer<typeof moveMemberBodySchema>;
