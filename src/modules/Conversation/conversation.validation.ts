import { z } from 'zod';

export const MAX_GROUP_MEMBERS = 30;
export const MAX_GROUPS_PER_DAY = 20;

export const idSchema = z.string().uuid();

const groupName = z.string().trim().min(1).max(120);

export const createGroupBodySchema = z.object({
  name: groupName,
  memberIds: z.array(z.string().uuid()).max(MAX_GROUP_MEMBERS).default([]),
});

export const listConversationsQuerySchema = z.object({
  archived: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const MAX_DESCRIPTION_LENGTH = 512;

export const updateConversationBodySchema = z
  .object({
    name: groupName.optional(),
    isArchived: z.boolean().optional(),
    // An empty description removes it.
    description: z
      .string()
      .trim()
      .max(MAX_DESCRIPTION_LENGTH, `A description can be ${MAX_DESCRIPTION_LENGTH} characters at most`)
      .transform((v) => (v === '' ? null : v))
      .nullable()
      .optional(),
    // The caller's own AVATAR upload, or null to remove the photo.
    avatarKey: z.string().min(1).max(400).nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

export const addMembersBodySchema = z.object({
  userIds: z.array(z.string().uuid()).min(1).max(MAX_GROUP_MEMBERS),
});

export const memberRoleBodySchema = z.object({ role: z.literal('ADMIN') });

export const transferBodySchema = z.object({ userId: z.string().uuid() });

export const muteBodySchema = z.object({ duration: z.enum(['8h', '1w', 'always', 'off']) });

export type CreateGroupInput = z.infer<typeof createGroupBodySchema>;
export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type UpdateConversationInput = z.infer<typeof updateConversationBodySchema>;
