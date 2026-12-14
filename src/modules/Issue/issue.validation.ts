import { z } from 'zod';
import { dayParam } from '../../utils/dayRange';
import { issueFilesSchema } from './issue.files';

export const issueIdSchema = z.string().uuid();

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
  text(max)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional();

const risk = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const status = z.enum(['OPEN', 'WIP', 'RESOLVED', 'CANCELLED', 'DISPUTE']);

const filterFields = {
  status: status.optional(),
  riskLevel: risk.optional(),
  serviceLineId: z.string().uuid().optional(),
  teamId: z.string().uuid().optional(),
  // T-322: issues on projects whose Sales team (through the profile) is this one.
  salesTeamId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  // T-350: raised date, inclusive Dhaka days (YYYY-MM-DD).
  from: dayParam,
  to: dayParam,
  search: z.string().trim().min(1).max(100).optional(),
};

export const issueFiltersQuery = z.object(filterFields);

// The grid loads up to 1,000 rows at once (ISS-10), so this list allows a larger page than the others.
export const listIssuesQuery = issueFiltersQuery.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  sort: z
    .enum(['createdAt', 'updatedAt', 'orderNumber', 'status', 'riskLevel', 'deadlineAt', 'valueCents', 'clientName'])
    .default('createdAt'),
  dir: z.enum(['asc', 'desc']).default('desc'),
});

export const autofillQuery = z.object({ orderNumber: text(100).min(1) });

export const createIssueBodySchema = z.object({
  orderNumber: text(100).min(1),
  summary: text(2000).min(1),
  // Autofilled from the project when there is one; typed values win over autofill.
  clientName: optionalText(200),
  profileName: optionalText(200),
  category: optionalText(200),
  instructionUrl: optionalText(500),
  pmAction: optionalText(2000),
  screenshotUrl: optionalText(500),
  documentUrl: optionalText(500),
  riskLevel: risk.optional(),
  // Needed only when the Order ID is not in the sheet.
  serviceLineId: z.string().uuid().optional(),
});

export const updateIssueBodySchema = z
  .object({
    version: z.number().int().min(0),
    orderNumber: text(100).min(1).optional(),
    summary: text(2000).min(1).optional(),
    clientName: text(200).min(1).optional(),
    profileName: optionalText(200),
    category: optionalText(200),
    instructionUrl: optionalText(500),
    pmAction: optionalText(2000),
    screenshotUrl: optionalText(500),
    documentUrl: optionalText(500),
    riskLevel: risk.optional(),
    serviceLineId: z.string().uuid().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'version'), { message: 'Nothing to change' });

export const changeStatusBodySchema = z.object({
  version: z.number().int().min(0),
  status,
  note: text(500).min(1, 'A one-line note is required'),
  // ADR 0080: proof files; Resolved needs at least one image.
  attachments: issueFilesSchema,
});

export const commentBodySchema = z.object({ note: text(2000).min(1) });

export type IssueFilters = z.infer<typeof issueFiltersQuery>;
export type ListIssuesInput = z.infer<typeof listIssuesQuery>;
export type CreateIssueInput = z.infer<typeof createIssueBodySchema>;
export type UpdateIssueInput = z.infer<typeof updateIssueBodySchema>;
export type ChangeStatusInput = z.infer<typeof changeStatusBodySchema>;
