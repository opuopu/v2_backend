import { z } from 'zod';
import { ACTIVITY_FILTERS } from './notification.constant';

export const listNotificationsQuerySchema = z.object({
  // ADR 0047: the opaque (createdAt, id) cursor from meta.nextCursor; a bare id from older clients still works.
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  // ADR 0043: the Activity filters.
  filter: z.enum(ACTIVITY_FILTERS).default('all'),
});

export const notificationIdSchema = z.string().regex(/^\d{1,18}$/);

/** ADR 0037: opening a project (and item) marks its notifications read. */
export const readItemSchema = z.object({ projectId: z.string().uuid(), itemId: z.string().uuid().optional() }).strict();

export const waitingSettingSchema = z.object({ hours: z.number().int().min(1).max(72) }).strict();

/** ADR 0043: opening Meetings or Issues clears its count. */
export const seenSchema = z.object({ area: z.enum(['meetings', 'issues']) }).strict();

export const projectIdSchema = z.string().uuid();
