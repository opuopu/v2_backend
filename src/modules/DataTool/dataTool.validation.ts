import { z } from 'zod';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-01-31');

export const deleteRangeBodySchema = z
  .object({
    from: day,
    to: day,
    confirm: z.literal('DELETE', { errorMap: () => ({ message: 'Type DELETE to confirm' }) }),
  })
  .refine((v) => v.from <= v.to, { message: 'from must not be after to', path: ['to'] });

export type DeleteRangeInput = z.infer<typeof deleteRangeBodySchema>;
