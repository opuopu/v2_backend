import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const projectIdSchema = z.string().uuid();
export const assigneeParamsSchema = z.object({ id: z.string().uuid(), userId: z.string().uuid() });

const status = z.enum(['NRA', 'WIP', 'DELIVERED', 'REVISION', 'ISSUES', 'CANCELLED']);
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

// Shared by the list and the status counts, so both show the same set.
const filters = {
  search: z.string().trim().min(1).max(100).optional(),
  teamId: z.string().uuid().optional(),
  mine: flag,
  includeGone: flag,
};

export const listProjectsQuery = paginationQuery.extend({ ...filters, status: status.optional() });
export const countProjectsQuery = z.object(filters);

export type ListProjectsInput = z.infer<typeof listProjectsQuery>;
export type CountProjectsInput = z.infer<typeof countProjectsQuery>;
