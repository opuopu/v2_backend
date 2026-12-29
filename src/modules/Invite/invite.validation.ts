import { z } from 'zod';
import { officialEmail } from '../../utils/officialEmail';

export const createInviteBodySchema = z.object({
  fullName: z.string().trim().min(1).max(200),
  email: officialEmail,
  employeeId: z.string().trim().min(1).max(64),
  unitId: z.string().uuid(),
  designationId: z.string().uuid(),
});

// bcrypt reads at most 72 bytes, so longer passwords are refused rather than silently cut.
const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, 'Password must be at most 72 bytes');

export const acceptInviteBodySchema = z.object({
  token: z.string().trim().min(1).max(256),
  password,
});

export type CreateInviteInput = z.infer<typeof createInviteBodySchema>;
export type AcceptInviteInput = z.infer<typeof acceptInviteBodySchema>;
