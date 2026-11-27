import { z } from 'zod';

export const viewIdSchema = z.string().uuid();

const page = z.enum(['issues', 'projects']);
const name = z.string().trim().min(1).max(60);
// Filters, sort, visible columns and widths. Kept small so a view cannot be used to store files.
const definition = z
  .record(z.string(), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 10_000, { message: 'The view is too large' });

export const listViewsQuery = z.object({ page });
export const createViewBodySchema = z.object({ page, name, definition });
export const updateViewBodySchema = z
  .object({ name: name.optional(), definition: definition.optional() })
  .refine((v) => v.name !== undefined || v.definition !== undefined, { message: 'Nothing to change' });

export type CreateViewInput = z.infer<typeof createViewBodySchema>;
export type UpdateViewInput = z.infer<typeof updateViewBodySchema>;
