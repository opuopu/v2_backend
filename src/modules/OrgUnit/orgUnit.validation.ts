import { z } from 'zod';

const name = z.string().trim().min(1).max(120);

export const unitIdSchema = z.string().uuid();

export const createUnitBodySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('DEPARTMENT'), name, departmentKind: z.enum(['SALES', 'OPERATION', 'BDT']) }),
  z.object({ type: z.literal('SERVICE_LINE'), name, parentId: z.string().uuid() }),
  z.object({ type: z.literal('TEAM'), name, parentId: z.string().uuid() }),
]);

export const renameUnitBodySchema = z.object({ name });

export type CreateUnitInput = z.infer<typeof createUnitBodySchema>;
export type RenameUnitInput = z.infer<typeof renameUnitBodySchema>;
