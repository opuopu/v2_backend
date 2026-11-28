import { z } from 'zod';

export const MAX_GROUP_MEMBERS = 30;
export const MAX_GROUPS_PER_DAY = 20;

export const idSchema = z.string().uuid();

const groupName = z.string().trim().min(1).max(120);

export const createGroupBodySchema = z.object({
  name: groupName,
  memberIds: z.array(z.string().uuid()).max(MAX_GROUP_MEMBERS).default([]),
});

export const createDirectBodySchema = z.object({ userId: z.string().uuid() });

export const listConversationsQuerySchema = z.object({
  archived: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const updateConversationBodySchema = z
  .object({ name: groupName.optional(), isArchived: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.isArchived !== undefined, { message: 'Nothing to change' });

export const addMembersBodySchema = z.object({
  userIds: z.array(z.string().uuid()).min(1).max(MAX_GROUP_MEMBERS),
});

export const memberRoleBodySchema = z.object({ role: z.literal('ADMIN') });

export const transferBodySchema = z.object({ userId: z.string().uuid() });

export const hideBodySchema = z.object({ hidden: z.boolean() });

export const muteBodySchema = z.object({ duration: z.enum(['8h', '1w', 'always', 'off']) });

export type CreateGroupInput = z.infer<typeof createGroupBodySchema>;
export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type UpdateConversationInput = z.infer<typeof updateConversationBodySchema>;
