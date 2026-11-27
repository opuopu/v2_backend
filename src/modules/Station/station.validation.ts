import { z } from 'zod';

export const stationIdSchema = z.string().uuid();

const assignment = z.object({
  userId: z.string().uuid(),
  // Profile names pasted one per line or separated by commas.
  profiles: z.string().trim().min(1, 'Paste at least one profile name').max(20_000),
});

export const stationBodySchema = z.object({
  shift: z.enum(['MORNING', 'EVENING', 'NIGHT']),
  title: z.string().trim().min(1, 'Title is required').max(200),
  assignments: z.array(assignment).max(200),
});

export const joinBodySchema = z.object({ profiles: assignment.shape.profiles });

export const validateProfilesBodySchema = z.object({ value: z.string().max(20_000) });

export type StationBody = z.infer<typeof stationBodySchema>;
