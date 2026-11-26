import { z } from 'zod';

// Parsed in the controller, not through validateRequest, so a malformed body gets the same
// response as wrong credentials.
export const loginBodySchema = z.object({
  employeeId: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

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
  newEmail: email,
  currentPassword: z.string().min(1).max(256),
});
export const emailChangeConfirmBodySchema = z.object({ token });

export type ResetConfirmInput = z.infer<typeof resetConfirmBodySchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordBodySchema>;
export type EmailChangeRequestInput = z.infer<typeof emailChangeRequestBodySchema>;
