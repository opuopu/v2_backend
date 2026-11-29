import { z } from 'zod';

const uuid = z.string().uuid();
const name = z.string().trim().min(1).max(120);
const category = z.string().trim().min(1).max(60);
const memberIds = z.array(uuid).max(200);

export const idSchema = uuid;

export const boardQuerySchema = z.object({
  teamId: uuid,
  q: z.string().trim().max(120).optional(),
});

export const createStationBodySchema = z.object({
  teamId: uuid,
  name,
  category,
  leaderId: uuid.nullable().optional(),
  memberIds: memberIds.optional(),
});

export const updateStationBodySchema = z
  .object({
    name: name.optional(),
    category: category.optional(),
    leaderId: uuid.nullable().optional(),
    memberIds: memberIds.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

/** Where a profile goes: a sales team, and a station of that team or none. */
export const placeProfileBodySchema = z.object({
  salesTeamId: uuid,
  stationId: uuid.nullable(),
});

export type CreateStationInput = z.infer<typeof createStationBodySchema>;
export type UpdateStationInput = z.infer<typeof updateStationBodySchema>;
export type PlaceProfileInput = z.infer<typeof placeProfileBodySchema>;
