import AppError from '../../errors/AppError';
import { isSuperAdmin } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type { DeleteRangeInput } from './dataTool.validation';

const FORBIDDEN = 'You are not allowed to do this';

// The whole first and last day, in UTC.
const rangeOf = (input: DeleteRangeInput) => ({
  gte: new Date(`${input.from}T00:00:00.000Z`),
  lte: new Date(`${input.to}T23:59:59.999Z`),
});

const requireSuperAdmin = (actor: Actor): void => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
};

export const deleteUpdateSheetRange = async (actor: Actor, input: DeleteRangeInput): Promise<{ deleted: number }> => {
  requireSuperAdmin(actor);
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.updateSheetEntry.deleteMany({ where: { createdAt: rangeOf(input) } });
    await writeAudit(tx, {
      entity: 'UPDATE_SHEET',
      entityId: `${input.from}..${input.to}`,
      action: 'DELETE',
      actorId: actor.id,
      meta: { tool: 'update-sheet-range-delete', from: input.from, to: input.to, count },
    });
    return { deleted: count };
  });
};

export const deleteIssueSheetRange = async (actor: Actor, input: DeleteRangeInput): Promise<{ deleted: number }> => {
  requireSuperAdmin(actor);
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.issueEntry.deleteMany({ where: { createdAt: rangeOf(input) } });
    await writeAudit(tx, {
      entity: 'ISSUE',
      entityId: `${input.from}..${input.to}`,
      action: 'DELETE',
      actorId: actor.id,
      meta: { tool: 'issue-sheet-range-delete', from: input.from, to: input.to, count },
    });
    return { deleted: count };
  });
};
