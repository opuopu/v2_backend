import { z } from 'zod';

const title = z.string().trim().min(1).max(200);
const body = z.string().trim().min(1).max(50_000);

export const announcementIdSchema = z.string().uuid();

export const createAnnouncementBodySchema = z.object({ title, body });

export const updateAnnouncementBodySchema = z
  .object({ title: title.optional(), body: body.optional() })
  .refine((v) => v.title !== undefined || v.body !== undefined, { message: 'Nothing to change' });

export type CreateAnnouncementInput = z.infer<typeof createAnnouncementBodySchema>;
export type UpdateAnnouncementInput = z.infer<typeof updateAnnouncementBodySchema>;
