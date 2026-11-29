import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canEditProfiles, salesProfileLimit } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type { CreateProfileInput, UpdateProfileInput } from './profile.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NAME_TAKEN = 'A profile with this name already exists';

const select = { id: true, name: true, isActive: true } as const;

export type ProfileView = { id: string; name: string; isActive: boolean };

const requireEditor = (actor: Actor, tree: OrgTree): void => {
  if (!canEditProfiles(actor, tree)) throw new AppError(403, FORBIDDEN);
};

const nameTaken = async (name: string, exceptId?: string): Promise<boolean> => {
  const found = await prisma.profile.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  return found !== null;
};

/**
 * Any active user can list. Inactive profiles are only returned to a Super Admin who asks. A Sales person
 * sees only their own sales team's profiles (ADR 0025).
 */
export const listProfiles = async (actor: Actor, tree: OrgTree, includeInactive: boolean): Promise<ProfileView[]> => {
  const all = includeInactive && canEditProfiles(actor, tree);
  const limit = salesProfileLimit(actor, tree);
  const where: Prisma.ProfileWhereInput = {
    ...(all ? {} : { isActive: true }),
    ...(limit === null ? {} : { salesTeamId: { in: limit } }),
  };
  return prisma.profile.findMany({ where, select, orderBy: { name: 'asc' } });
};

export const createProfile = async (actor: Actor, tree: OrgTree, input: CreateProfileInput): Promise<ProfileView> => {
  requireEditor(actor, tree);
  if (await nameTaken(input.name)) throw new AppError(409, NAME_TAKEN);
  return prisma.$transaction(async (tx) => {
    const created = await tx.profile.create({ data: { name: input.name }, select });
    await writeAudit(tx, {
      entity: 'PROFILE',
      entityId: created.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { ...created } },
    });
    return created;
  });
};

/** Rename, activate or deactivate. Projects and entries that use a profile keep it. */
export const updateProfile = async (actor: Actor, tree: OrgTree, id: string, input: UpdateProfileInput): Promise<ProfileView> => {
  requireEditor(actor, tree);
  const before = await prisma.profile.findUnique({ where: { id }, select });
  if (!before) throw new AppError(404, 'Profile not found');
  const data: { name?: string; isActive?: boolean } = {};
  if (input.name !== undefined && input.name !== before.name) data.name = input.name;
  if (input.isActive !== undefined && input.isActive !== before.isActive) data.isActive = input.isActive;
  if (Object.keys(data).length === 0) return before;
  if (data.name !== undefined && (await nameTaken(data.name, id))) throw new AppError(409, NAME_TAKEN);

  return prisma.$transaction(async (tx) => {
    const updated = await tx.profile.update({ where: { id }, data, select });
    await writeAudit(tx, {
      entity: 'PROFILE',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: {
        before: { name: before.name, isActive: before.isActive },
        after: { name: updated.name, isActive: updated.isActive },
      },
    });
    return updated;
  });
};
