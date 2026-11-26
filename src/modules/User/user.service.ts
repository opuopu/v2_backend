import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canBlock,
  canDeleteUser,
  canRestoreUser,
  canUnblock,
  isAtOrBelow,
  isLive,
  isSuperAdmin,
} from '../../authz/rules';
import type { Actor, OrgTree, Person, Position } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser, type SafeUser } from '../../lib/safeUser';
import { buildMeta, getPagination } from '../../utils/pagination';
import { disconnectUser } from './user.hooks';
import type { ListUsersQuery } from './user.validation';

const FORBIDDEN = 'You are not allowed to do this';

const targetSelect = {
  id: true,
  systemRole: true,
  accountStatus: true,
  deletedAt: true,
  memberships: { select: { unitId: true, position: true } },
} as const;

type TargetRow = {
  id: string;
  systemRole: Person['systemRole'];
  accountStatus: Person['accountStatus'];
  deletedAt: Date | null;
  memberships: { unitId: string; position: Position }[];
};

const toPerson = (u: TargetRow): Person => ({
  id: u.id,
  systemRole: u.systemRole,
  accountStatus: u.accountStatus,
  deleted: u.deletedAt !== null,
  memberships: u.memberships.map((m) => ({ unitId: m.unitId, position: m.position })),
});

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
    await writeAudit(tx, {
      entity: 'USER',
      entityId: id,
      action: kind,
      actorId: actor.id,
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

/** Super Admin only, within 90 days. Heads restoring is U-11: refused until decided. */
export const restoreUser = async (actor: Actor, id: string): Promise<void> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  const row = await load(id);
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
