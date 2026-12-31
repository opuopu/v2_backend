import { z } from 'zod';
import { DC_MAX_ATTACHMENTS, DC_TEXT_MAX } from './dc.limits';

const uuid = z.string().uuid();
const bigintId = z.string().regex(/^\d{1,18}$/, 'Invalid id');
const optStr = z.string().trim().max(200).optional();
const page = z.coerce.number().int().min(1).default(1);

export const idParam = uuid;
export const messageIdParam = bigintId;

export const listClientsQuery = z.object({
  page,
  limit: z.coerce.number().int().refine((n) => [25, 50, 100].includes(n), 'limit is 25, 50 or 100').default(25),
  search: optStr,
  opsManagerId: uuid.optional(),
  teamId: uuid.optional(),
  salesTeamId: uuid.optional(),
  tab: z.enum(['all', 'unassigned', 'archived']).default('all'),
});
export type ListClientsQuery = z.infer<typeof listClientsQuery>;

const country = z.string().trim().length(2).toUpperCase();
const nationalNumber = z.string().trim().min(1).max(40);
export const phoneBody = z.union([z.object({ raw: z.string().trim().min(1).max(40) }), z.object({ country: country.optional(), number: nationalNumber })]);
export type PhoneBody = z.infer<typeof phoneBody>;

const name = z.string().trim().min(1, 'Add the client name').max(120);
const projectName = z.string().trim().min(1, 'Add the project name').max(200);
const variables = z.record(z.string().max(60), z.string().max(1024)).default({});

export const createClientBody = z.object({
  name,
  country: country.optional(),
  number: nationalNumber,
  projectName,
  opsManagerId: uuid.nullish(),
  teamId: uuid.nullish(),
  salesTeamId: uuid.nullish(),
  firstMessage: z.union([z.object({ skip: z.literal(true) }), z.object({ templateId: uuid, variables, consent: z.literal(true) })]),
});
export type CreateClientBody = z.infer<typeof createClientBody>;

export const patchClientBody = z
  .object({ name: name.optional(), country: country.optional(), number: nationalNumber.optional(), projectName: projectName.optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change');
export type PatchClientBody = z.infer<typeof patchClientBody>;

export const teamsOptionsQuery = z.object({ opsManagerId: uuid.optional() });
export const peopleOptionsQuery = z.object({ search: optStr, excludeTeamId: uuid.optional() });

export const putPeopleBody = z.object({
  opsManagerId: uuid.nullable(),
  teamId: uuid.nullable(),
  salesTeamId: uuid.nullable(),
  opsMemberIds: z.array(uuid).max(200),
  otherTeamIds: z.array(uuid).max(200),
  salesMemberIds: z.array(uuid).max(200),
});
export type PutPeopleBody = z.infer<typeof putPeopleBody>;

// ADR 0144: the "People in this chat" panel.
const idList = z.array(uuid).max(200);
export const putPanelBody = z.object({
  version: z.string().trim().min(1).max(64),
  managerIds: idList,
  opsTeamIds: idList,
  opsMemberIds: idList,
  salesTeamIds: idList,
  salesMemberIds: idList,
  otherIds: idList,
  /** ADR 0145: the full list of people given the contact details after the save. Omitted = unchanged. */
  contactIds: idList.optional(),
});
export type PutPanelBody = z.infer<typeof putPanelBody>;

const csvIds = z
  .string()
  .trim()
  .max(4000)
  .refine((v) => v === '' || v.split(',').every((p) => uuid.safeParse(p.trim()).success), 'Use a comma-separated list of ids')
  .optional();
export const panelOptionsQuery = z
  .object({
    kind: z.enum(['managers', 'opsTeams', 'opsMembers', 'salesTeams', 'salesMembers', 'others']),
    managerIds: csvIds,
    teamIds: csvIds,
    salesTeamIds: csvIds,
    q: z.string().trim().max(100).optional(),
  })
  .transform(({ q, ...rest }) => ({ ...rest, search: q || undefined }));
export type PanelOptionsQuery = z.infer<typeof panelOptionsQuery>;

export const chatsQuery = z.object({
  cursor: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  search: optStr,
  filter: z.enum(['all', 'unread', 'waiting']).default('all'),
  archived: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});
export type ChatsQuery = z.infer<typeof chatsQuery>;

export const messagesQuery = z.object({ before: bigintId.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });

const clientKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid clientKey');
const attachment = z.object({
  key: z.string().min(1).max(500),
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(1).max(150),
  size: z.number().int().positive(),
});

export const sendBody = z
  .object({
    clientKey,
    body: z.string().max(DC_TEXT_MAX, `A WhatsApp message can be ${DC_TEXT_MAX} characters at most`).optional(),
    replyToId: bigintId.optional(),
    attachments: z.array(attachment).max(DC_MAX_ATTACHMENTS).default([]),
  })
  .refine((b) => (b.body ?? '').trim().length > 0 || b.attachments.length > 0, 'Write a message first');
export type SendBody = z.infer<typeof sendBody>;

export const templateSendBody = z.object({ clientKey, templateId: uuid, variables });
export type TemplateSendBody = z.infer<typeof templateSendBody>;

export const readBody = z.object({ messageId: bigintId });
export const presignBody = z.object({ fileName: z.string().trim().min(1).max(200), mimeType: z.string().trim().min(1).max(150), size: z.number().int().positive() });

const blankToUndef = (v: unknown) => (v === '' ? undefined : v);
const accessTab = z.enum(['sales', 'operations']).default('sales');
export const ACCESS_ROLES = { sales: ['SALES_LEADER', 'SALES_MEMBER'], operations: ['OPS_MANAGER', 'TEAM_LEADER', 'OPS_MEMBER'] } as const;
/** Access page filters: team is a team id, or on Operations "managers" (Ops Managers only) or "none" (no team). */
const accessFilter = z
  .object({
    tab: accessTab,
    search: optStr,
    team: z.preprocess(blankToUndef, z.union([uuid, z.enum(['managers', 'none'])]).optional()),
    role: z.preprocess(blankToUndef, z.enum(['SALES_LEADER', 'SALES_MEMBER', 'OPS_MANAGER', 'TEAM_LEADER', 'OPS_MEMBER']).optional()),
  })
  .superRefine((q, ctx) => {
    if (q.role && !(ACCESS_ROLES[q.tab] as readonly string[]).includes(q.role)) ctx.addIssue({ code: 'custom', path: ['role'], message: 'This role is not on this tab' });
    if ((q.team === 'managers' || q.team === 'none') && q.tab !== 'operations') ctx.addIssue({ code: 'custom', path: ['team'], message: 'This filter is for Operations only' });
  });
export const accessQuery = z.intersection(accessFilter, z.object({ page, limit: z.coerce.number().int().min(1).max(100).default(50) }));
export type AccessQuery = z.infer<typeof accessQuery>;
export const accessAllQuery = accessFilter;
export type AccessFilter = z.infer<typeof accessFilter>;
export const accessFiltersQuery = z.object({ tab: accessTab });
export const putAccessBody = z.object({
  changes: z.array(z.object({ userId: uuid, useChats: z.boolean(), manageClients: z.boolean(), automation: z.boolean() })).min(1).max(500),
});

const reminder = z.object({
  id: z.string().trim().min(1).max(40),
  enabled: z.boolean(),
  after: z.number().int().min(1).max(10_000),
  unit: z.enum(['minutes', 'hours']),
  notify: z.enum(['EVERYONE', 'TEAM_LEADER', 'MANAGERS']),
});
export const putAutomationBody = z.object({
  reminders: z.array(reminder).max(10),
  autoReplyEnabled: z.boolean(),
  autoReplyText: z.string().max(DC_TEXT_MAX),
  restartTemplateId: uuid.nullable(),
});
export type PutAutomationBody = z.infer<typeof putAutomationBody>;

export const auditQuery = z.object({ page, limit: z.coerce.number().int().min(1).max(100).default(50), clientId: uuid.optional() });
