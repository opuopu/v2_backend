import { z } from 'zod';

export const idSchema = z.string().uuid();

export const addProfilesBodySchema = z.object({ names: z.string().min(1).max(50_000) });

export const moveProfilesBodySchema = z.object({ profileIds: z.array(z.string().uuid()).min(1).max(500) });

export const MAX_NAME_LENGTH = 120;
