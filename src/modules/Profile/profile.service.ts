import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canChangeProfile, canEditProfiles, canManageAllProfiles, canManageUnassignedProfiles, salesProfileNames } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { isNameTaken, isUniqueViolation, NAME_TAKEN, refreshProjectNames, relinkProjects } from '../../lib/profileNames';
import { normaliseProfileName } from '../../lib/profileName';
import { kamCheck, namesInSheet } from './profile.sheet';
import type { CreateProfileInput, UpdateProfileInput } from './profile.validation';

const FORBIDDEN = 'You are not allowed to do this';

const select = { id: true, name: true, isActive: true } as const;

export type ProfileView = { id: string; name: string; isActive: boolean };
export type RenameResult = ProfileView & { linkedProjects: number };

const requireEditor = (actor: Actor, tree: OrgTree): void => {
  if (!canEditProfiles(actor, tree)) throw new AppError(403, FORBIDDEN);
};

/** A unique violation from a concurrent add or rename becomes the same 409 as the pre-check. */
const nameClash = (err: unknown): never => {
  if (isUniqueViolation(err)) throw new AppError(409, NAME_TAKEN);
  throw err;
};

/**
 * Any active user can list. Inactive profiles are only returned to a Super Admin who asks. A Sales Leader sees only
 * their own team's profiles (ADR 0025), a plain Sales member only the ones they hold now (ADR 0102 §8).
 */
export const listProfiles = async (actor: Actor, tree: OrgTree, includeInactive: boolean): Promise<ProfileView[]> => {
  const all = includeInactive && canEditProfiles(actor, tree);
  const limit = salesProfileNames(actor, tree);
  const where: Prisma.ProfileWhereInput = {
    ...(all ? {} : { isActive: true }),
    ...(limit === null ? {} : { OR: [{ salesTeamId: { in: limit.led } }, { salesTeamId: { in: limit.member }, holds: { some: { userId: actor.id, endedAt: null } } }] }),
  };
  return prisma.profile.findMany({ where, select, orderBy: { name: 'asc' } });
};

export const createProfile = async (actor: Actor, tree: OrgTree, input: CreateProfileInput): Promise<ProfileView> => {
  // ADR 0098: BDT adds profiles too, like Super Admin.
  if (!canEditProfiles(actor, tree) && !canManageUnassignedProfiles(actor, tree)) throw new AppError(403, FORBIDDEN);
  if (await isNameTaken(prisma, input.name)) throw new AppError(409, NAME_TAKEN);
  // T-410: the Super Admin and BDT with profile access may add a name the KAM sheet does not have.
  const name = (await namesInSheet([input.name], { allowMissing: canManageAllProfiles(actor, tree) })).get(normaliseProfileName(input.name)) as string;
  return prisma
    .$transaction(async (tx) => {
      const created = await tx.profile.create({ data: { name }, select });
      const linkedProjects = await relinkProjects(tx, created.id);
      await writeAudit(tx, {
        entity: 'PROFILE',
        entityId: created.id,
        action: 'CREATE',
        actorId: actor.id,
        changes: { before: null, after: { ...created } },
        meta: { name: created.name, linkedProjects },
      });
      return created;
    })
    .catch(nameClash);
};

/**
 * ADR 0048: the old name stays as an alias (the trigger keeps every name in `profile_names`), and the names of
 * linked projects, their chats and stored notifications follow the new name.
 */
const rename = async (actor: Actor, id: string, before: ProfileView & { salesTeamId: string | null }, typed: string) => {
  if (await isNameTaken(prisma, typed, id)) throw new AppError(409, NAME_TAKEN);
  // ADR 0122: only once the KAM sheet has the new name and no longer the old one; the sheet's spelling is kept.
  const name = await kamCheck.rename(before.name, typed);
  return prisma
    .$transaction(async (tx) => {
      const updated = await tx.profile.update({ where: { id }, data: { name }, select });
      await refreshProjectNames(tx, id);
      const linkedProjects = await relinkProjects(tx, id);
      await writeAudit(tx, {
        entity: 'PROFILE',
        entityId: id,
        action: 'PROFILE_RENAME',
        actorId: actor.id,
        changes: { before: { name: before.name }, after: { name: updated.name } },
        meta: { name: updated.name, fromName: before.name, toName: updated.name, teamId: before.salesTeamId },
      });
      return { ...updated, linkedProjects };
    })
    .catch(nameClash);
};

/**
 * Rename (ADR 0048: the profile's team editors) and activate or deactivate (Super Admin or the Sales Head).
 * Projects and entries that use a profile keep it.
 */
export const updateProfile = async (actor: Actor, tree: OrgTree, id: string, input: UpdateProfileInput): Promise<RenameResult> => {
  const before = await prisma.profile.findUnique({ where: { id }, select: { ...select, salesTeamId: true } });
  if (!before) throw new AppError(404, 'Profile not found');
  const renaming = input.name !== undefined && input.name !== before.name;
  const toggling = input.isActive !== undefined && input.isActive !== before.isActive;
  if (renaming && !canChangeProfile(actor, tree, before.salesTeamId)) throw new AppError(403, FORBIDDEN);
  if (toggling) requireEditor(actor, tree);

  let current: RenameResult = { id: before.id, name: before.name, isActive: before.isActive, linkedProjects: 0 };
  if (renaming) current = await rename(actor, id, before, input.name as string);
  if (toggling) {
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.profile.update({ where: { id }, data: { isActive: input.isActive }, select });
      await writeAudit(tx, {
        entity: 'PROFILE',
        entityId: id,
        action: 'UPDATE',
        actorId: actor.id,
        changes: { before: { isActive: before.isActive }, after: { isActive: row.isActive } },
        meta: { name: row.name },
      });
      return row;
    });
    current = { ...current, ...updated };
  }
  return current;
};

export type DeleteResult = { id: string; name: string; hidden: boolean };

/**
 * T-408: why a profile cannot be deleted yet. Both are checked and every reason is listed: it still has WIP projects
 * in the portal (deliver them first), and the KAM sheet still has its name (remove it there first).
 */
export type DeleteCheck = { wipProjects: number; inKamSheet: boolean; reasons: string[] };

export const deleteBlockers = async (p: { id: string; name: string; names: { name: string }[] }): Promise<DeleteCheck> => {
  const [wipProjects, inKamSheet] = await Promise.all([
    prisma.project.count({ where: { profileId: p.id, status: 'WIP' } }),
    kamCheck.inSheet([p.name, ...p.names.map((n) => n.name)]),
  ]);
  const reasons: string[] = [];
  if (wipProjects > 0) reasons.push(`It has ${wipProjects} WIP ${wipProjects === 1 ? 'project' : 'projects'} in the portal. Deliver ${wipProjects === 1 ? 'it' : 'them'} first.`);
  if (inKamSheet) reasons.push('It is still in the KAM sheet. Remove it from the KAM sheet first.');
  return { wipProjects, inKamSheet, reasons };
};

const loadForDelete = async (actor: Actor, tree: OrgTree, id: string) => {
  const p = await prisma.profile.findUnique({ where: { id }, select: { id: true, name: true, salesTeamId: true, isActive: true, names: { select: { name: true } } } });
  if (!p) throw new AppError(404, 'Profile not found');
  // T-408: only the Super Admin deletes a profile; BDT with profile access and Sales leaders can still add and edit.
  if (actor.systemRole !== 'SUPER_ADMIN') throw new AppError(403, 'Only the Super Admin can delete a profile');
  return p;
};

/** GET /profiles/:id/delete-check: what the delete popup shows before anything is deleted. */
export const deleteCheck = async (actor: Actor, tree: OrgTree, id: string): Promise<DeleteCheck> => deleteBlockers(await loadForDelete(actor, tree, id));

/**
 * ADR 0048, 0122: only once the KAM sheet has neither the name nor its other KAM names. A profile that projects or
 * update entries use is hidden (isActive false) and keeps every link; an unused one is deleted with its names.
 */
export const deleteProfile = async (actor: Actor, tree: OrgTree, id: string): Promise<DeleteResult> => {
  const p = await loadForDelete(actor, tree, id);
  // T-408: refused while it has WIP projects or the KAM sheet still has it; every reason in one message.
  const check = await deleteBlockers(p);
  if (check.reasons.length) throw new AppError(409, `Can't delete ${p.name} yet. ${check.reasons.join(' ')}`);

  return prisma.$transaction(async (tx) => {
    // Lock the row so a sync linking a project waits, then count inside the same transaction.
    await tx.$queryRaw`SELECT 1 FROM "profiles" WHERE "id" = ${id}::uuid FOR UPDATE`;
    const projects = await tx.project.count({ where: { profileId: id } });
    // ADR 0123: BDT updates keep their profile too.
    const updates = (await tx.updateSheetEntry.count({ where: { profileId: id } })) + (await tx.bdtUpdate.count({ where: { profileId: id } }));
    if (projects > 0 || updates > 0) {
      if (p.isActive) {
        await tx.profile.update({ where: { id }, data: { isActive: false } });
        await writeAudit(tx, {
          entity: 'PROFILE',
          entityId: id,
          action: 'UPDATE',
          actorId: actor.id,
          changes: { before: { isActive: true }, after: { isActive: false } },
          meta: { name: p.name, teamId: p.salesTeamId, hidden: true, projects, updates },
        });
      }
      return { id: p.id, name: p.name, hidden: true };
    }
    const aliases = p.names.map((r) => r.name).filter((n) => n !== p.name);
    await tx.profile.delete({ where: { id } });
    await writeAudit(tx, {
      entity: 'PROFILE',
      entityId: id,
      action: 'PROFILE_DELETE',
      actorId: actor.id,
      changes: { before: { name: p.name, salesTeamId: p.salesTeamId }, after: null },
      meta: { name: p.name, teamId: p.salesTeamId, aliases },
    });
    return { id: p.id, name: p.name, hidden: false };
  });
};
