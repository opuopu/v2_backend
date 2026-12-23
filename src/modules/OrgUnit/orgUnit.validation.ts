import { z } from 'zod';

const name = z.string().trim().min(1).max(120);

export const unitIdSchema = z.string().uuid();

export const createUnitBodySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('DEPARTMENT'), name, departmentKind: z.enum(['SALES', 'OPERATION', 'BDT']) }),
  z.object({ type: z.literal('SERVICE_LINE'), name, parentId: z.string().uuid() }),
  z.object({ type: z.literal('TEAM'), name, parentId: z.string().uuid() }),
]);

export const renameUnitBodySchema = z.object({ name });

export const createTeamBodySchema = z.object({ name, parentId: z.string().uuid(), leadUserId: z.string().uuid() });

export const changeLeadBodySchema = z.object({
  userId: z.string().uuid(),
  /** ADR 0116: on an Operation service line, take a plain Member out of their one Operation team first. */
  moveFromTeam: z.boolean().optional(),
});

export const moveTeamBodySchema = z.object({ parentId: z.string().uuid() });

export type CreateUnitInput = z.infer<typeof createUnitBodySchema>;
export type RenameUnitInput = z.infer<typeof renameUnitBodySchema>;
export type CreateTeamInput = z.infer<typeof createTeamBodySchema>;
export type MoveTeamInput = z.infer<typeof moveTeamBodySchema>;
export type ChangeLeadInput = z.infer<typeof changeLeadBodySchema>;
