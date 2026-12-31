import bcrypt from 'bcryptjs';
import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import AppError from '../../errors/AppError';
import { invalidateOrgTree } from '../../authz/orgTree';
import {
  ADD_TO_OWN_TEAMS,
  canAddMember,
  canAddPeopleTo,
  canBlock,
  canDeleteUser,
  canPurgeUser,
  canResetPassword,
  canRestoreUser,
  canUnblock,
  isAtOrBelow,
  isLive,
  isSuperAdmin,
  positionProblem,
} from '../../authz/rules';
import type { Actor, OrgTree, Person, Position } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { disconnect } from '../../lib/realtime';
import { generateTempPassword, TEMP_PASSWORD_TTL_MS } from '../Auth/auth.utils';
import { safeUserSelect, toSafeUser, type SafeUser } from '../../lib/safeUser';
import { buildMeta, getPagination } from '../../utils/pagination';
import { unassignOpenOrders } from '../Membership/membership.hooks';
import { makeRoomForLeader, type AfterLeaderChange } from '../Membership/membership.service';
import { disconnectUser } from './user.hooks';
import type { AddTeamMemberInput, ListUsersQuery } from './user.validation';

const FORBIDDEN = 'You are not allowed to do this';

const targetSelect = {
  id: true,
  systemRole: true,
  accountStatus: true,
  deletedAt: true,
  purgedAt: true,
  memberships: { select: { unitId: true, position: true } },
} as const;

type TargetRow = {
  id: string;
  systemRole: Person['systemRole'];
  accountStatus: Person['accountStatus'];
  deletedAt: Date | null;
  purgedAt: Date | null;
  memberships: { unitId: string; position: Position }[];
};

const toPerson = (u: TargetRow): Person => ({
  id: u.id,
  systemRole: u.systemRole,
  accountStatus: u.accountStatus,
  deleted: u.deletedAt !== null,
  memberships: u.memberships.map((m) => ({ unitId: m.unitId, position: m.position })),
});

/** The team the person belongs to, recorded in the log so a team's activity can be listed. */
const teamIdOf = (tree: OrgTree, memberships: { unitId: string }[]): string | null =>
  memberships.find((m) => tree.get(m.unitId)?.type === 'TEAM')?.unitId ?? null;

/** Units the caller may look into: everything below any unit they lead or deputise. null means everyone. */
const listScope = (actor: Actor, tree: OrgTree): string[] | null => {
  if (!isLive(actor)) throw new AppError(403, FORBIDDEN);
  if (isSuperAdmin(actor)) return null;
  const roots = actor.memberships.filter((m) => m.position !== 'MEMBER').map((m) => m.unitId);
  const ids: string[] = [];
  for (const node of tree.values()) {
    if (roots.some((r) => isAtOrBelow(tree, node.id, r))) ids.push(node.id);
  }
  // Plain members and Viewers have no directory view (undecided, denied).
  if (ids.length === 0) throw new AppError(403, FORBIDDEN);
  return ids;
};

export const listUsers = async (
  actor: Actor,
  tree: OrgTree,
  query: ListUsersQuery,
): Promise<{ data: SafeUser[]; meta: ReturnType<typeof buildMeta> }> => {
  const scope = listScope(actor, tree);
  // Only Super Admin sees deleted accounts (they are the only one who can restore).
  if (query.deleted && scope !== null) throw new AppError(403, FORBIDDEN);

  const where: Prisma.UserWhereInput = {
    deletedAt: query.deleted ? { not: null } : null,
    ...(query.status ? { accountStatus: query.status } : {}),
    ...(scope ? { memberships: { some: { unitId: { in: scope } } } } : {}),
    ...(query.unitId ? { AND: [{ memberships: { some: { unitId: { in: [...tree.values()].filter((n) => isAtOrBelow(tree, n.id, query.unitId!)).map((n) => n.id) } } } }] } : {}),
    ...(query.q
      ? {
          OR: [
            { fullName: { contains: query.q, mode: 'insensitive' } },
            { employeeId: { contains: query.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const { page, limit, skip, take } = getPagination(query);
  const [rows, total] = await Promise.all([
    prisma.user.findMany({ where, select: safeUserSelect, orderBy: { fullName: 'asc' }, skip, take }),
    prisma.user.count({ where }),
  ]);
  return { data: rows.map(toSafeUser), meta: buildMeta(page, limit, total) };
};

const load = async (id: string): Promise<TargetRow> => {
  const row = await prisma.user.findUnique({ where: { id }, select: targetSelect });
  if (!row) throw new AppError(404, 'User not found');
  return row;
};

type Change = 'BLOCK' | 'UNBLOCK' | 'DELETE';

const apply = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  kind: Change,
  allowed: (a: Actor, t: OrgTree, p: Person) => boolean,
): Promise<void> => {
  const row = await load(id);
  // Scope first, so an out-of-scope caller learns nothing about the account's state.
  if (!allowed(actor, tree, toPerson(row))) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt !== null) throw new AppError(404, 'User not found');
  if (kind === 'BLOCK' && row.accountStatus !== 'ACTIVE') throw new AppError(409, 'The account is not active');
  if (kind === 'UNBLOCK' && row.accountStatus !== 'BLOCKED') throw new AppError(409, 'The account is not blocked');

  await prisma.$transaction(async (tx) => {
    const guard =
      kind === 'BLOCK'
        ? { accountStatus: 'ACTIVE' as const }
        : kind === 'UNBLOCK'
          ? { accountStatus: 'BLOCKED' as const }
          : {};
    const data =
      kind === 'BLOCK'
        ? { accountStatus: 'BLOCKED' as const, sessionVersion: { increment: 1 } }
        : kind === 'UNBLOCK'
          ? { accountStatus: 'ACTIVE' as const }
          : { deletedAt: new Date(), sessionVersion: { increment: 1 } };
    const res = await tx.user.updateMany({ where: { id, deletedAt: null, ...guard }, data });
    if (res.count !== 1) throw new AppError(409, 'The account changed, try again');
    // ADR 0097 §10: a blocked or deleted account keeps no thread from an old team (ADR 0096).
    if (kind !== 'UNBLOCK') await tx.projectFollower.deleteMany({ where: { userId: id } });
    // ADR 0077: their open orders go back to the team's New / Unassigned list, as on removal from a team.
    if (kind !== 'UNBLOCK') await unassignOpenOrders(tx, id, {}, actor.id, kind === 'BLOCK' ? 'assignee blocked' : 'assignee deleted');
    await writeAudit(tx, {
      entity: 'USER',
      entityId: id,
      action: kind,
      actorId: actor.id,
      meta: { teamId: teamIdOf(tree, row.memberships) },
      changes:
        kind === 'DELETE'
          ? { before: { deleted: false }, after: { deleted: true } }
          : {
              before: { accountStatus: row.accountStatus },
              after: { accountStatus: kind === 'BLOCK' ? 'BLOCKED' : 'ACTIVE' },
            },
    });
  });
  if (kind !== 'UNBLOCK') await disconnectUser(id);
};

export const blockUser = (actor: Actor, tree: OrgTree, id: string) => apply(actor, tree, id, 'BLOCK', canBlock);
export const unblockUser = (actor: Actor, tree: OrgTree, id: string) =>
  apply(actor, tree, id, 'UNBLOCK', canUnblock);
export const deleteUser = (actor: Actor, tree: OrgTree, id: string) =>
  apply(actor, tree, id, 'DELETE', canDeleteUser);

/** ADR 0102 §18: the Super Admin corrects a person's name. Every list, message and log shows the new one. */
export const renameUser = async (actor: Actor, tree: OrgTree, id: string, fullName: string): Promise<{ id: string; name: string }> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  return prisma.$transaction(async (tx) => {
    const row = await tx.user.findUnique({ where: { id }, select: { fullName: true, deletedAt: true, memberships: { select: { unitId: true } } } });
    if (!row || row.deletedAt !== null) throw new AppError(404, 'User not found');
    if (row.fullName === fullName) return { id, name: fullName };
    const res = await tx.user.updateMany({ where: { id, deletedAt: null, fullName: row.fullName }, data: { fullName } });
    if (res.count !== 1) throw new AppError(409, 'The account changed, try again');
    await writeAudit(tx, {
      entity: 'USER',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      meta: { teamId: teamIdOf(tree, row.memberships) },
      changes: { before: { fullName: row.fullName }, after: { fullName } },
    });
    return { id, name: fullName };
  });
};

/** Super Admin only, within 90 days. Heads restoring is U-11: refused until decided. */
export const restoreUser = async (actor: Actor, id: string): Promise<void> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  const row = await load(id);
  if (row.purgedAt) throw new AppError(409, 'A permanently deleted account cannot be restored');
  if (row.deletedAt === null) throw new AppError(409, 'The account is not deleted');
  if (!canRestoreUser(actor, row.deletedAt)) {
    throw new AppError(409, 'Accounts can only be restored within 90 days of deletion');
  }
  const deletedAt = row.deletedAt;
  await prisma.$transaction(async (tx) => {
    const res = await tx.user.updateMany({
      where: { id, deletedAt },
      data: { deletedAt: null, sessionVersion: { increment: 1 } },
    });
    if (res.count !== 1) throw new AppError(409, 'The account changed, try again');
    await writeAudit(tx, {
      entity: 'USER',
      entityId: id,
      action: 'RESTORE',
      actorId: actor.id,
      changes: { before: { deleted: true }, after: { deleted: false } },
    });
  });
};

// ─────────────── Members (ADR 0036) ───────────────

export const PURGED_NAME = 'Deleted user';

const tempPassword = async () => {
  const password = generateTempPassword();
  return {
    password,
    passwordHash: await bcrypt.hash(password, config.bcrypt_salt_rounds),
    expiresAt: new Date(Date.now() + TEMP_PASSWORD_TTL_MS),
  };
};

export const DELETED_ACCOUNT = 'DELETED_ACCOUNT';

/**
 * 409 "Already used by <name>" when the email or employee ID belongs to someone else. ADR 0117: when it belongs to a
 * deleted account the message says so; the Super Admin gets `code: DELETED_ACCOUNT` and may resend with
 * `replaceDeleted`, which permanently deletes that account (as "Permanently delete" does) to free the ID.
 */
const assertUnused = async (actor: Actor, tree: OrgTree, email: string | null, employeeId: string, replaceDeleted: boolean): Promise<void> => {
  const found = await prisma.user.findMany({
    where: { OR: [...(email ? [{ email }] : []), { employeeId: { equals: employeeId, mode: 'insensitive' } }] },
    select: { id: true, fullName: true, deletedAt: true },
  });
  const live = found.find((u) => u.deletedAt === null);
  if (live) throw new AppError(409, `Already used by ${live.fullName}`);
  if (found.length === 0) return;
  const admin = isSuperAdmin(actor);
  if (admin && replaceDeleted) {
    for (const u of found) await purgeUser(actor, tree, u.id);
    return;
  }
  const names = found.map((u) => u.fullName).join(', ');
  throw new AppError(
    409,
    `Already used by ${names}, whose account was deleted. ${admin ? 'Permanently delete that account to free it, then add this person.' : 'Ask a Super Admin to permanently delete that account, then try again.'}`,
    '',
    admin ? DELETED_ACCOUNT : undefined,
  );
};

export type AddTeamMemberResult = { user: SafeUser; temporaryPassword: string; tempPasswordExpiresAt: Date };

/**
 * Adds a new person to a unit with a temporary password, shown once. ADR 0099: any open unit, not only a team, with or
 * without an email, as a member or as its leader. ADR 0112: also a Manager or a Leader inside their own teams. Only the hash is stored.
 */
export const addTeamMember = async (
  actor: Actor,
  tree: OrgTree,
  teamId: string,
  input: AddTeamMemberInput,
): Promise<AddTeamMemberResult> => {
  // ADR 0112: the Super Admin anywhere, a Manager in their own area, a Leader in their own team.
  if (!canAddPeopleTo(actor, tree, teamId)) throw new AppError(403, ADD_TO_OWN_TEAMS);
  const team = tree.get(teamId);
  const problem = team ? positionProblem(tree, teamId, input.position) : null;
  if (!team) throw new AppError(404, 'Team not found');
  if (problem) throw new AppError(400, problem);
  // Scope first, so a caller outside the team learns nothing about people or designations.
  if (!canAddMember(actor, tree, { unitId: teamId, target: null, position: input.position, designationValid: true })) {
    throw new AppError(403, FORBIDDEN);
  }
  if (input.designationId) {
    const designation = await prisma.designation.findFirst({
      where: { id: input.designationId, isActive: true },
      select: { id: true },
    });
    if (!designation) throw new AppError(400, 'Choose an active designation');
  }
  const email = input.email ?? null;
  await assertUnused(actor, tree, email, input.employeeId, input.replaceDeleted === true);

  const temp = await tempPassword();
  const now = new Date();
  let afterCommit: AfterLeaderChange = async () => undefined;
  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        employeeId: input.employeeId,
        fullName: input.fullName,
        email,
        designationId: input.designationId ?? null,
        accountStatus: 'ACTIVE',
        emailVerifiedAt: email ? now : null,
        passwordHash: temp.passwordHash,
        mustChangePassword: true,
        tempPasswordExpiresAt: temp.expiresAt,
      },
      select: { id: true },
    });
    afterCommit = await makeRoomForLeader(tx, actor, tree, teamId, input.position, null, user.id);
    const membership = await tx.membership.create({
      data: { userId: user.id, unitId: teamId, position: input.position, addedById: actor.id },
      select: { id: true },
    });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'CREATE',
      actorId: actor.id,
      meta: { via: 'ADD_MEMBER', unitId: teamId, designationId: input.designationId ?? null },
    });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: membership.id,
      action: 'CREATE',
      actorId: actor.id,
      meta: { userId: user.id, unitId: teamId, teamId, position: input.position, via: 'ADD_MEMBER' },
    });
    return tx.user.findUniqueOrThrow({ where: { id: user.id }, select: safeUserSelect });
  });
  invalidateOrgTree();
  await afterCommit();
  return { user: toSafeUser(created), temporaryPassword: temp.password, tempPasswordExpiresAt: temp.expiresAt };
};

/**
 * A new temporary password, shown once. Sets the must-change flag again and raises sessionVersion,
 * which logs out every session.
 */
export const resetPassword = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
): Promise<{ temporaryPassword: string; tempPasswordExpiresAt: Date }> => {
  const row = await load(id);
  if (!canResetPassword(actor, tree, toPerson(row))) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt !== null) throw new AppError(404, 'User not found');
  if (row.accountStatus !== 'ACTIVE') throw new AppError(409, 'The account is not active');

  const temp = await tempPassword();
  await prisma.$transaction(async (tx) => {
    const res = await tx.user.updateMany({
      where: { id, deletedAt: null, accountStatus: 'ACTIVE' },
      data: {
        passwordHash: temp.passwordHash,
        mustChangePassword: true,
        tempPasswordExpiresAt: temp.expiresAt,
        sessionVersion: { increment: 1 },
      },
    });
    if (res.count !== 1) throw new AppError(409, 'The account changed, try again');
    // Open reset links stop working.
    await tx.authToken.updateMany({
      where: { userId: id, kind: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: new Date() },
    });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: id,
      action: 'RESET_PASSWORD',
      actorId: actor.id,
      meta: { tempPasswordExpiresAt: temp.expiresAt.toISOString(), teamId: teamIdOf(tree, row.memberships) },
    });
  });
  await disconnect(id).catch(() => undefined);
  return { temporaryPassword: temp.password, tempPasswordExpiresAt: temp.expiresAt };
};

/**
 * Permanent delete: anonymises the person and keeps every row that points at them (posts, status
 * changes, issues, meetings, chat messages), which then show "Deleted user". It cannot be undone.
 */
export const purgeUser = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  const row = await load(id);
  if (!canPurgeUser(actor, tree, toPerson(row))) throw new AppError(403, FORBIDDEN);
  if (row.purgedAt) throw new AppError(409, 'The account is already permanently deleted');
  // A soft deleted account is out of sight for everyone but Super Admin.
  if (row.deletedAt !== null && !isSuperAdmin(actor)) throw new AppError(404, 'User not found');

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const res = await tx.user.updateMany({
      where: { id, purgedAt: null },
      data: {
        fullName: PURGED_NAME,
        email: `deleted-${id}@deleted.invalid`,
        employeeId: `deleted-${id}`,
        passwordHash: null,
        avatarKey: null,
        emailVerifiedAt: null,
        mustChangePassword: false,
        tempPasswordExpiresAt: null,
        accountStatus: 'BLOCKED',
        purgedAt: now,
        deletedAt: row.deletedAt ?? now,
        sessionVersion: { increment: 1 },
      },
    });
    if (res.count !== 1) throw new AppError(409, 'The account changed, try again');
    await tx.membership.deleteMany({ where: { userId: id } });
    await tx.authToken.deleteMany({ where: { userId: id } });
    await tx.userToolPermission.deleteMany({ where: { userId: id } });
    await tx.pushSubscription.deleteMany({ where: { userId: id } });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: id,
      action: 'PURGE',
      actorId: actor.id,
      meta: {
        memberships: row.memberships.map((m) => ({ unitId: m.unitId, position: m.position })),
        teamId: teamIdOf(tree, row.memberships),
      },
    });
  });
  invalidateOrgTree();
  await disconnect(id).catch(() => undefined);
};
