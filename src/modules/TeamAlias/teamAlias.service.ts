import AppError from '../../errors/AppError';
import { canMapTeamAlias, departmentKindOf } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { buildMeta, getPagination, type PaginationInput } from '../../utils/pagination';
import { normaliseAliasText } from './teamAlias.utils';
import type { CreateAliasInput, UpdateAliasInput } from './teamAlias.validation';

const FORBIDDEN = 'You are not allowed to do this';

const select = {
  id: true,
  text: true,
  createdAt: true,
  team: { select: { id: true, name: true } },
} as const;

/** True when the actor may map to at least one team: Super Admin, and Heads of a service line or Operation. */
export const canManageAnyAlias = (actor: Actor, tree: OrgTree): boolean =>
  [...tree.values()].some((n) => n.type === 'TEAM' && canMapTeamAlias(actor, tree, n.id));

/** Delivered By always names an Operation team. A wrong mapping to another team can still be moved or removed. */
const requireOperationTeam = (tree: OrgTree, teamId: string): void => {
  if (departmentKindOf(tree, teamId) !== 'OPERATION') throw new AppError(400, 'Pick an Operation team');
};

export const listAliases = async (actor: Actor, tree: OrgTree, input: PaginationInput) => {
  if (!canManageAnyAlias(actor, tree)) throw new AppError(403, FORBIDDEN);
  const { page, limit, skip, take } = getPagination(input);
  const [rows, total] = await Promise.all([
    prisma.teamAlias.findMany({ select, orderBy: [{ text: 'asc' }], skip, take }),
    prisma.teamAlias.count(),
  ]);
  return { data: rows, meta: buildMeta(page, limit, total) };
};

export const createAlias = async (actor: Actor, tree: OrgTree, input: CreateAliasInput) => {
  if (!canMapTeamAlias(actor, tree, input.teamId)) throw new AppError(403, FORBIDDEN);
  requireOperationTeam(tree, input.teamId);
  const text = normaliseAliasText(input.text);
  return prisma.$transaction(async (tx) => {
    if (await tx.teamAlias.findUnique({ where: { text }, select: { id: true } })) {
      throw new AppError(409, 'This text is already mapped');
    }
    const row = await tx.teamAlias.create({ data: { text, teamId: input.teamId, createdById: actor.id }, select });
    await writeAudit(tx, {
      entity: 'TEAM_ALIAS',
      entityId: row.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { text, teamId: input.teamId },
    });
    return row;
  });
};

// Moving a text to another team needs the right over the old team and the new one.
export const updateAlias = async (actor: Actor, tree: OrgTree, id: string, input: UpdateAliasInput) => {
  return prisma.$transaction(async (tx) => {
    const found = await tx.teamAlias.findUnique({ where: { id }, select: { id: true, teamId: true } });
    if (!found) throw new AppError(404, 'Mapping not found');
    if (!canMapTeamAlias(actor, tree, found.teamId) || !canMapTeamAlias(actor, tree, input.teamId)) {
      throw new AppError(403, FORBIDDEN);
    }
    requireOperationTeam(tree, input.teamId);
    const row = await tx.teamAlias.update({ where: { id }, data: { teamId: input.teamId }, select });
    await writeAudit(tx, {
      entity: 'TEAM_ALIAS',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { teamId: { from: found.teamId, to: input.teamId } },
    });
    return row;
  });
};

export const deleteAlias = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  await prisma.$transaction(async (tx) => {
    const found = await tx.teamAlias.findUnique({ where: { id }, select: { id: true, text: true, teamId: true } });
    if (!found) throw new AppError(404, 'Mapping not found');
    if (!canMapTeamAlias(actor, tree, found.teamId)) throw new AppError(403, FORBIDDEN);
    await tx.teamAlias.delete({ where: { id } });
    await writeAudit(tx, {
      entity: 'TEAM_ALIAS',
      entityId: id,
      action: 'DELETE',
      actorId: actor.id,
      changes: { text: found.text, teamId: found.teamId },
    });
  });
};
