import { z } from 'zod';

export const AUDIT_ENTITIES = [
  'USER',
  'ORG_UNIT',
  'MEMBERSHIP',
  'DESIGNATION',
  'TOOL_PERMISSION',
  'PROFILE',
  'PROJECT',
  'SHEET_SOURCE',
  'TEAM_ALIAS',
  'PROJECT_ASSIGNEE',
  'UPDATE_SHEET',
  'ISSUE',
  'QUEUE',
  'COMPLAINT',
] as const;

export const listAuditQuerySchema = z.object({
  entity: z.enum(AUDIT_ENTITIES).optional(),
  entityId: z.string().trim().min(1).max(100).optional(),
  actorId: z.string().uuid().optional(),
  // Rows with an id above this one; the id is a rising number sent as a string.
  cursor: z.string().regex(/^\d{1,18}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type ListAuditQuery = z.infer<typeof listAuditQuerySchema>;
