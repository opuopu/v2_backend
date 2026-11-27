import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const queueIdSchema = z.string().uuid();

export const queueBodySchema = z.object({
  // One profile name, as typed today. Names are unique, so it picks exactly one profile.
  profileName: z
    .string()
    .trim()
    .min(1, 'Please enter a profile name.')
    .max(200)
    .refine((v) => !/[\r\n]/.test(v), 'Please enter one profile name.'),
  clientName: z.string().trim().min(1, 'Client name is required.').max(200),
  orderNumber: z.string().trim().max(100).optional(),
  message: z.string().trim().min(1, 'Message is required.').max(5000),
  serviceLineId: z.string().uuid().optional(),
});

const link = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  url: z
    .string()
    .trim()
    .min(1, 'URL is required')
    .max(2000)
    .refine((v) => {
      try {
        return ['http:', 'https:'].includes(new URL(v).protocol);
      } catch {
        return false;
      }
    }, 'URL must start with http:// or https://'),
});

export const submitLinksBodySchema = z.object({ links: z.array(link).min(1, 'At least one link is required.').max(50) });

export const validateProfileBodySchema = z.object({ value: z.string().max(500) });

export const listQueuesQuerySchema = paginationQuery.extend({
  status: z.enum(['REQUESTED', 'GIVEN']).optional(),
  profileIds: z
    .string()
    .optional()
    .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean))
    .refine((ids) => ids.every((id) => z.string().uuid().safeParse(id).success), 'Bad profile id'),
  searchQuery: z.string().trim().max(200).optional(),
});

export type QueueBody = z.infer<typeof queueBodySchema>;
export type ListQueuesQuery = z.infer<typeof listQueuesQuerySchema>;
