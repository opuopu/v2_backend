import { z } from 'zod';

export const listNotificationsQuerySchema = z.object({
  // Rows with an id below this one; the id is a rising number sent as a string.
  cursor: z.string().regex(/^\d{1,18}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const notificationIdSchema = z.string().regex(/^\d{1,18}$/);
