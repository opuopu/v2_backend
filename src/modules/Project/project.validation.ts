import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const projectIdSchema = z.string().uuid();
export const assigneeParamsSchema = z.object({ id: z.string().uuid(), userId: z.string().uuid() });

const status = z.enum(['NRA', 'WIP', 'DELIVERED', 'REVISION', 'ISSUES', 'CANCELLED', 'MAINTENANCE']);
// T-322: `open` on the list = every status that is not Delivered or Cancelled.
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

/** ADR 0098: comma-separated team ids of one side. */
const idList = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v),
  z.array(z.string().uuid()).max(100).optional(),
);

// Shared by the list and the status counts, so both show the same set.
const filters = {
  search: z.string().trim().min(1).max(100).optional(),
  teamId: z.string().uuid().optional(),
  opsTeamIds: idList,
  salesTeamIds: idList,
  mine: flag,
  includeGone: flag,
  // ADR 0048: "No team" projects.
  salesTeam: z.enum(['none']).optional(),
  // T-322: projects with no Operation team yet.
  operationTeam: z.enum(['none']).optional(),
  // ADR 0088: "Missing amount" moved here from My Work's WIP list (projects with no Total Project Value).
  missingAmount: flag,
  // ADR 0098: open projects past the sheet deadline, or due in the next 2 days.
  due: z.enum(['late', 'soon']).optional(),
  // ADR 0098: projects whose thread waits on one side.
  waiting: z.enum(['ops', 'sales']).optional(),
};

export const listProjectsQuery = paginationQuery.extend({ ...filters, status: status.or(z.literal('open')).optional() });
export const countProjectsQuery = z.object(filters);

export const findProjectsQuery = z.object({
  client: z.string().trim().min(1).max(200).optional(),
  profile: z.string().trim().min(1).max(200).optional(),
  q: z.string().trim().min(1).max(100).optional(),
});

export const clientGroupBody = z.object({
  client: z.string().trim().min(1).max(200),
  profile: z.string().trim().min(1).max(200),
  // Typed by the team: a positive amount with up to 2 decimals.
  amount: z
    .string()
    .trim()
    .regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter the amount as a number, for example 1200 or 1200.50')
    .refine((v) => Number(v) > 0, 'The amount must be more than zero'),
});

export type ListProjectsInput = z.infer<typeof listProjectsQuery>;
export type CountProjectsInput = z.infer<typeof countProjectsQuery>;
