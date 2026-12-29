import { z } from 'zod';
import { officialEmail } from '../../utils/officialEmail';

// Parsed in the controller, not through validateRequest, so a malformed body gets the same
// response as wrong credentials.
// ADR 0036: the login field takes an employee ID or an email. `identifier` and `email` are accepted
// as other names for the same field.
const loginId = z.string().trim().min(1).max(254);
export const loginBodySchema = z
  .object({
    identifier: loginId.optional(),
    employeeId: loginId.optional(),
    email: loginId.optional(),
    password: z.string().min(1).max(256),
  })
  .transform((b) => ({ employeeId: b.identifier ?? b.employeeId ?? b.email ?? '', password: b.password }))
  .refine((b) => b.employeeId.length > 0);

export type LoginInput = z.infer<typeof loginBodySchema>;

const email = z.string().trim().toLowerCase().email().max(254);
const token = z.string().trim().min(1).max(256);

// bcrypt reads at most 72 bytes, so longer passwords are refused rather than silently cut.
const newPassword = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, 'Password must be at most 72 bytes');

export const resetRequestBodySchema = z.object({ email });
export const resetConfirmBodySchema = z.object({ token, password: newPassword });
export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword,
});
export const emailChangeRequestBodySchema = z.object({
  newEmail: officialEmail,
  currentPassword: z.string().min(1).max(256),
});
export const emailChangeConfirmBodySchema = z.object({ token });
export const firstPasswordBodySchema = z.object({ newPassword });

export type ResetConfirmInput = z.infer<typeof resetConfirmBodySchema>;
export type FirstPasswordInput = z.infer<typeof firstPasswordBodySchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordBodySchema>;
export type EmailChangeRequestInput = z.infer<typeof emailChangeRequestBodySchema>;
