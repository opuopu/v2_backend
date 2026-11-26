import AppError from '../../errors/AppError';
import { canGrantTool, canRevokeTool } from '../../authz/rules';
import type { Actor, OrgTree, Person, Position, ToolPermission } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';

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

const load = async (id: string): Promise<TargetRow> => {
  const row = await prisma.user.findUnique({ where: { id }, select: targetSelect });
  if (!row) throw new AppError(404, 'User not found');
  return row;
};

export const listToolPermissions = async (actor: Actor, tree: OrgTree, userId: string) => {
  const row = await load(userId);
  // A person may see their own grants; otherwise the same scope as granting applies.
  if (actor.id !== userId && !canGrantTool(actor, tree, toPerson(row))) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt !== null) throw new AppError(404, 'User not found');
  const rows = await prisma.userToolPermission.findMany({
    where: { userId },
    select: { permission: true, createdAt: true },
    orderBy: { permission: 'asc' },
  });
  return rows.map((r) => ({ permission: r.permission, grantedAt: r.createdAt }));
};

export const grantToolPermission = async (
  actor: Actor,
  tree: OrgTree,
  userId: string,
  permission: ToolPermission,
): Promise<void> => {
  const row = await load(userId);
  // Scope first, so an out-of-scope caller learns nothing about the account.
  if (!canGrantTool(actor, tree, toPerson(row))) throw new AppError(403, FORBIDDEN);
  if (row.deletedAt !== null) throw new AppError(404, 'User not found');
  // U-18: undecided, denied until decided (a Viewer holding a grant).
  if (row.systemRole === 'VIEWER') throw new AppError(409, 'A viewer cannot hold tool permissions');

  await prisma.$transaction(async (tx) => {
    const existing = await tx.userToolPermission.findUnique({
      where: { userId_permission: { userId, permission } },
      select: { id: true },
    });
    if (existing) return; // Already granted: nothing changes, nothing to audit.
    await tx.userToolPermission.create({ data: { userId, permission, grantedById: actor.id } });
    await writeAudit(tx, {
      entity: 'TOOL_PERMISSION',
      entityId: userId,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: { granted: false }, after: { granted: true } },
      meta: { permission },
    });
  });
};

export const revokeToolPermission = async (
  actor: Actor,
  userId: string,
  permission: ToolPermission,
): Promise<void> => {
  // U-14: undecided, so only Super Admin may revoke.
  if (!canRevokeTool(actor)) throw new AppError(403, FORBIDDEN);
  await load(userId);

  await prisma.$transaction(async (tx) => {
    const res = await tx.userToolPermission.deleteMany({ where: { userId, permission } });
    if (res.count === 0) return;
    await writeAudit(tx, {
      entity: 'TOOL_PERMISSION',
      entityId: userId,
      action: 'DELETE',
      actorId: actor.id,
      changes: { before: { granted: true }, after: { granted: false } },
      meta: { permission },
    });
  });
};
