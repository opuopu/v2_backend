import { z } from 'zod';

export const TOOL_PERMISSIONS = [
  'UPDATE_SHEET_CREATE',
  'UPDATE_SHEET_TL_CHECK',
  'UPDATE_SHEET_DONE',
  'ISSUE_CREATE',
  'ISSUE_UPDATE',
  'ANNOUNCEMENT_CREATE',
] as const;

export const userIdSchema = z.string().uuid();
export const permissionSchema = z.enum(TOOL_PERMISSIONS);
