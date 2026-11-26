import { z } from 'zod';

const name = z.string().trim().min(1).max(120);

export const designationIdSchema = z.string().uuid();

export const createDesignationBodySchema = z.object({ name });

export const updateDesignationBodySchema = z
  .object({ name: name.optional(), isActive: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.isActive !== undefined, { message: 'Nothing to change' });

export const reorderDesignationsBodySchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
});

export const listDesignationsQuerySchema = z.object({
  includeInactive: z.enum(['true', 'false']).optional(),
});

export type CreateDesignationInput = z.infer<typeof createDesignationBodySchema>;
export type UpdateDesignationInput = z.infer<typeof updateDesignationBodySchema>;
export type ReorderDesignationsInput = z.infer<typeof reorderDesignationsBodySchema>;
