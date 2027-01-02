import { z } from 'zod';
import { MAX_FILE_BYTES, MAX_FILE_TEXT } from '../File/file.constant';
import { issueFilesSchema } from '../Issue/issue.files';
import { dayParam } from '../../utils/dayRange';
import { MAX_FILES, MAX_TEXT, MEETING_JOIN_MAX, POST_KINDS, UPDATE_TYPES } from './work.constant';

export const idSchema = z.string().uuid();

const attachment = z.object({
  key: z.string().min(1).max(500),
  name: z.string().trim().min(1).max(200),
  contentType: z.string().max(100),
  size: z.number().int().positive().max(MAX_FILE_BYTES, MAX_FILE_TEXT),
});

/** 2027-01-02 client rule: a written message needs at least 1 word (was 2). A post with only files (or a Meeting / Ask
 *  feedback with no text) still has an empty body and is not affected. */
export const MIN_WORDS = 1;
export const TOO_SHORT = 'Write at least 1 word';
export const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const messageText = z
  .string()
  .max(MAX_TEXT)
  .refine((t) => !t.trim() || wordCount(t) >= MIN_WORDS, TOO_SHORT);

export const postBodySchema = z.object({
  kind: z.enum(POST_KINDS),
  body: messageText.optional().default(''),
  readyToShare: z.boolean().optional().default(false),
  /** ADR 0059: only WORK_UPDATE may be DRAFT or DELIVERY. */
  updateType: z.enum(UPDATE_TYPES).optional().default('UPDATE'),
  attachments: z.array(attachment).max(MAX_FILES).optional().default([]),
  /** T-289: Daily log only, 0 to 100 in steps of 10. Range and step are checked in the service for a friendly message. */
  progress: z.number({ invalid_type_error: 'Pick a progress from 0 to 100%' }).optional(),
  /** T-289: Meeting only. T-308 / ADR 0061: the link (https://, 500 max, checked in the service) and who joins (user ids). */
  meeting: z
    .object({
      scheduledAt: z.string().max(40).optional(),
      link: z.string().trim().max(2000).optional(),
      joinIds: z.array(z.string().uuid()).max(MEETING_JOIN_MAX, 'Pick up to 50 people').optional(),
    })
    .optional(),
  /** T-325 / ADR 0068 §4: the order the post is about; the server checks the caller may act on it. Default: the current order. */
  orderId: z.string().uuid('Pick one of the project orders').optional(),
  /** ADR 0153: the message of this thread this one replies to. */
  replyToId: z.string().uuid('That message is not in this thread').optional(),
});
export type PostBody = z.infer<typeof postBodySchema>;

export const quickBodySchema = z.object({ phrase: z.number().int().min(0).max(50), orderId: z.string().uuid('Pick one of the project orders').optional() });

export const statusBodySchema = z.object({
  status: z.enum(['ACKNOWLEDGED', 'DONE']),
  /** Copy for client: Sales on a work update. */
  copied: z.boolean().optional().default(false),
});
export type StatusBody = z.infer<typeof statusBodySchema>;

/** Comma-separated UUIDs (ADR 0034). */
const idList = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v),
  z.array(z.string().uuid()).max(100).optional(),
);
export const filterQuerySchema = z.object({ teamIds: idList, profileIds: idList, opsTeamIds: idList, salesTeamIds: idList });
export type FilterQuery = z.infer<typeof filterQuerySchema>;

const flag = z.preprocess((v) => v === '1' || v === 'true', z.boolean());

/** ADR 0041: cursor paging; `since` (ISO time) answers only rows changed after it, unpaged. */
const paging = (max: number) => ({
  limit: z.coerce.number().int().min(1).max(max).default(max),
  cursor: z.string().max(500).optional(),
  since: z.string().datetime().optional(),
});
export const LIST_PAGE = 30;
export const SIDE_PAGE = 20;

export const listQuerySchema = z.object({
  ...paging(LIST_PAGE),
  tab: z.enum(['WIP', 'MAINTENANCE', 'DELIVERED']).default('WIP'),
  q: z.string().trim().max(100).optional(),
  teamIds: idList,
  profileIds: idList,
  /** ADR 0035: projects whose Total Project Value is empty. */
  missingAmount: flag,
  /** ADR 0035: projects with no Operation team; the only way an Operation manager sees them. */
  noTeam: flag,
  /** ADR 0044: only projects with activity by someone else since the caller last opened them. */
  unread: flag,
  /** ADR 0044: only projects the caller muted (ADR 0043). */
  muted: flag,
});
export type ListQuery = z.infer<typeof listQuerySchema>;

export const queueQuerySchema = z.object({
  ...paging(LIST_PAGE),
  q: z.string().trim().max(100).optional(),
  teamIds: idList,
  profileIds: idList,
  unread: flag,
  muted: flag,
});
export type QueueQuery = z.infer<typeof queueQuerySchema>;

export const tabCountQuerySchema = listQuerySchema.omit({ tab: true, limit: true, cursor: true, since: true });
export type TabCountQuery = z.infer<typeof tabCountQuerySchema>;

export const sidePageSchema = z.object({ limit: paging(SIDE_PAGE).limit, cursor: paging(SIDE_PAGE).cursor });
/** T-323: numbered pages for the Issues and Meetings pages, asked for with `page`. 20 rows by default, 100 at most. */
export const NUMBERED_MAX = 100;
export const numberedPageSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000),
  limit: z.coerce.number().int().min(1).max(NUMBERED_MAX).default(SIDE_PAGE),
});
/** With `page` the list answers that numbered page; without it the ADR 0041 cursor pages. */
export type SidePage = { limit: number; cursor?: string; page?: number };
export const sidePageOf = (query: Record<string, unknown>): SidePage =>
  query.page !== undefined ? numberedPageSchema.parse(query) : sidePageSchema.parse(query);

export const viewQuerySchema = z.object({ peek: z.enum(['1', 'true']).optional() });

// ───────── T-160: issues and meetings from the project ─────────

export const issueRaiseSchema = z.object({
  reason: z.enum(['LONG_NO_UPDATE', 'CLIENT_MAY_CANCEL', 'CLIENT_UNHAPPY', 'DEADLINE_AT_RISK', 'CUSTOM']),
  remarks: z.string().max(2000).optional(),
  // ADR 0080: images and files showing the issue.
  attachments: issueFilesSchema,
});
export type IssueRaiseBody = z.infer<typeof issueRaiseSchema>;

export const issueListQuerySchema = z.object({
  filter: z.enum(['open', 'resolved', 'all']).default('open'),
  projectId: z.string().uuid().optional(),
  // T-322: only issues on projects of this Sales team. Never dropped, so an id outside the caller's scope gives nothing.
  salesTeamId: z.string().uuid().optional(),
  // T-350: raised date, inclusive Dhaka days (YYYY-MM-DD).
  from: dayParam,
  to: dayParam,
});

export const meetingCreateSchema = z.object({
  scheduledAt: z.string().min(1).max(40),
  note: z.string().max(500).optional(),
});
export type MeetingCreateBody = z.infer<typeof meetingCreateSchema>;

export const meetingChangeSchema = z.union([
  z.object({ cancel: z.literal(true) }),
  z.object({ scheduledAt: z.string().min(1).max(40) }),
]);
export type MeetingChangeBody = z.infer<typeof meetingChangeSchema>;

/** A YYYY-MM-DD day; anything else is ignored. */
const dayOnly = z.preprocess((v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : undefined), z.string().optional());
const uuidOrNone = z.preprocess((v) => (typeof v === 'string' && z.string().uuid().safeParse(v).success ? v : undefined), z.string().optional());
// T-351 / ADR 0089: Project and From / To (meeting time, Dhaka days) filters.
export const meetingListQuerySchema = z.object({ when: z.enum(['upcoming', 'past']).default('upcoming'), projectId: uuidOrNone, from: dayOnly, to: dayOnly });

// ───────── T-170: change team, sync log ─────────

export const teamChangeSchema = z.object({ teamId: z.string().uuid() });

export const syncRunsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ───────── T-194 / ADR 0041: history pages, changes, log, search ─────────

export const historyQuerySchema = z
  .object({ before: z.string().max(500).optional(), after: z.string().max(500).optional(), around: z.string().uuid().optional(), orderId: z.string().uuid().optional() })
  .refine((q) => [q.before, q.after, q.around].filter(Boolean).length <= 1, { message: 'Use one of before, after or around' });
export type HistoryQuery = z.infer<typeof historyQuerySchema>;

export const changesQuerySchema = z.object({
  sinceEventId: z.string().regex(/^\d{1,19}$/, 'Invalid event id'),
  read: flag.optional(),
});
export type ChangesQuery = z.infer<typeof changesQuerySchema>;

export const LOG_PAGE = 50;
export const logQuerySchema = z.object({ limit: paging(LOG_PAGE).limit, cursor: paging(LOG_PAGE).cursor });
export type LogQuery = z.infer<typeof logQuerySchema>;

export const searchQuerySchema = z.object({ q: z.string().trim().min(1).max(100), limit: paging(SIDE_PAGE).limit, cursor: paging(SIDE_PAGE).cursor });
export type SearchQuery = z.infer<typeof searchQuerySchema>;
