import { z } from 'zod';
import { departmentKindOf, isSuperAdmin, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';

// ADR 0122: the Super Admin chooses which BDT members manage profiles (the Profiles page, add, edit, delete, team, CSV).

export const ONLY_SUPER_ADMIN =
  'Only the Super Admin can change profile access.';
export const NOT_IN_BDT = 'This person is not in the BDT department.';

export const accessBodySchema = z.object({ on: z.boolean() }).strict();

export type AccessPerson = {
  id: string;
  name: string;
  employeeId: string;
  role: string;
  profileAccess: boolean;
};

const requireSuperAdmin = (actor: Actor) => {
  if (!isWriter(actor) || !isSuperAdmin(actor))
    throw new AppError(403, ONLY_SUPER_ADMIN);
};

const bdtUnitIds = (tree: OrgTree) =>
  [...tree.values()]
    .filter((n) => n.isActive && departmentKindOf(tree, n.id) === 'BDT')
    .map((n) => n.id);

const POSITION: Record<string, string> = {
  HEAD: 'Leader',
  DEPUTY: 'Deputy',
  MANAGER: 'Manager',
  MEMBER: 'Member',
};

/** Active members of the BDT department, by name. */
export const listAccess = async (
  actor: Actor,
  tree: OrgTree,
): Promise<AccessPerson[]> => {
  requireSuperAdmin(actor);
  const units = bdtUnitIds(tree);
  if (units.length === 0) return [];
  const users = await prisma.user.findMany({
    where: {
      deletedAt: null,
      accountStatus: 'ACTIVE',
      memberships: { some: { unitId: { in: units } } },
    },
    select: {
      id: true,
      fullName: true,
      employeeId: true,
      profileAccess: true,
      memberships: {
        where: { unitId: { in: units } },
        select: { position: true },
      },
    },
    orderBy: { fullName: 'asc' },
  });
  return users.map((u) => ({
    id: u.id,
    name: u.fullName,
    employeeId: u.employeeId,
    role: POSITION[u.memberships[0]?.position ?? 'MEMBER'] ?? 'Member',
    profileAccess: u.profileAccess,
  }));
};

/** Switch one BDT member's profile access on or off, with an audit row. */
export const setAccess = async (
  actor: Actor,
  tree: OrgTree,
  userId: string,
  on: boolean,
): Promise<{ id: string; profileAccess: boolean }> => {
  requireSuperAdmin(actor);
  const units = bdtUnitIds(tree);
  const user = await prisma.user.findFirst({
    where: {
      id: userId,
      deletedAt: null,
      memberships: { some: { unitId: { in: units } } },
    },
    select: { id: true, fullName: true, profileAccess: true },
  });
  if (!user) throw new AppError(400, NOT_IN_BDT);
  if (user.profileAccess === on) return { id: user.id, profileAccess: on };
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { profileAccess: on },
    });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: {
        before: { profileAccess: user.profileAccess },
        after: { profileAccess: on },
      },
      meta: { name: user.fullName, profileAccess: on },
    });
  });
  return { id: user.id, profileAccess: on };
};
