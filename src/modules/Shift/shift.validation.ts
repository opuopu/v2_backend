import { z } from 'zod';

export const BAD_NAME = 'Write a name for the shift, up to 60 letters.';
export const BAD_TIME = 'Use a time like 18:00.';
export const NOTHING_TO_CHANGE = 'Nothing to change.';
export const BAD_INPUT = 'Check the name, start and end, then try again.';

const name = z.string({ required_error: BAD_NAME, invalid_type_error: BAD_NAME }).trim().min(1, BAD_NAME).max(60, BAD_NAME);
// HH:mm, 24-hour wall time in Asia/Dhaka.
const time = z.string({ required_error: BAD_TIME, invalid_type_error: BAD_TIME }).regex(/^([01]\d|2[0-3]):[0-5]\d$/, BAD_TIME);
const flag = z.boolean({ required_error: BAD_INPUT, invalid_type_error: BAD_INPUT });

export const shiftIdSchema = z.string().uuid();

export const createShiftBodySchema = z
  .object({ name, startTime: time, endTime: time }, { required_error: BAD_INPUT, invalid_type_error: BAD_INPUT })
  .strict(BAD_INPUT);

export const updateShiftBodySchema = z
  .object(
    { name: name.optional(), startTime: time.optional(), endTime: time.optional(), isActive: flag.optional() },
    { required_error: BAD_INPUT, invalid_type_error: BAD_INPUT },
  )
  .strict(BAD_INPUT)
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: NOTHING_TO_CHANGE });

export const listShiftsQuerySchema = z.object({ includeInactive: z.enum(['true', 'false']).optional() });

export type CreateShiftInput = z.infer<typeof createShiftBodySchema>;
export type UpdateShiftInput = z.infer<typeof updateShiftBodySchema>;

// T-276: Start shift and mid-shift add.
export const PICK_SHIFT = 'Pick a shift.';
export const NOTHING_TICKED = 'Tick at least one profile.';
const uuid = (message: string) => z.string({ required_error: message, invalid_type_error: message }).uuid(message);

export const startShiftBodySchema = z
  .object(
    {
      shiftId: uuid(PICK_SHIFT),
      profileIds: z
        .array(uuid(NOTHING_TICKED), { required_error: NOTHING_TICKED, invalid_type_error: NOTHING_TICKED })
        .min(1, NOTHING_TICKED)
        .max(200, NOTHING_TICKED),
    },
    { required_error: PICK_SHIFT, invalid_type_error: PICK_SHIFT },
  )
  .strict(BAD_INPUT);

export const addProfileBodySchema = z
  .object({ profileId: uuid(NOTHING_TICKED) }, { required_error: NOTHING_TICKED, invalid_type_error: NOTHING_TICKED })
  .strict(BAD_INPUT);

/** Take over: `shiftId` only when the caller is not on shift yet (the shift opens with the take over). */
export const takeOverBodySchema = z.object({ shiftId: uuid(BAD_INPUT).optional() }, { invalid_type_error: BAD_INPUT }).strict(BAD_INPUT);

export type StartShiftInput = z.infer<typeof startShiftBodySchema>;

// T-277: Give to, Temporary access and the allow list name a member; Live profiles may name a team.
export const PICK_MEMBER = 'Pick a member.';
export const memberBodySchema = z
  .object({ userId: uuid(PICK_MEMBER) }, { required_error: PICK_MEMBER, invalid_type_error: PICK_MEMBER })
  .strict(BAD_INPUT);
export const allowBodySchema = z
  .object({ profileId: uuid(NOTHING_TICKED) }, { required_error: NOTHING_TICKED, invalid_type_error: NOTHING_TICKED })
  .strict(BAD_INPUT);
// ADR 0102 §8: the profile search of a Sales member or Leader.
export const SEARCH_MIN = 5;
export const SEARCH_SHORT = `Type at least ${SEARCH_MIN} letters of the profile name.`;
export const profileSearchQuerySchema = z.object({
  q: z
    .string({ required_error: SEARCH_SHORT, invalid_type_error: SEARCH_SHORT })
    .transform((v) => v.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(SEARCH_MIN, SEARCH_SHORT).max(100, 'Type a shorter name.')),
});
export const liveQuerySchema = z.object({ teamId: z.string().uuid().optional() });

// T-331 / ADR 0069 §4: Start with profiles (none ticked is allowed: the shift still starts).
export const startWithProfilesBodySchema = z
  .object(
    {
      shiftId: uuid(PICK_SHIFT),
      profileIds: z.array(uuid(BAD_INPUT), { required_error: BAD_INPUT, invalid_type_error: BAD_INPUT }).max(20, 'Pick at most 20 profiles.'),
    },
    { required_error: PICK_SHIFT, invalid_type_error: PICK_SHIFT },
  )
  .strict(BAD_INPUT);
