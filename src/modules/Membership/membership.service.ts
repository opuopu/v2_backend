import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { invalidateOrgTree } from '../../authz/orgTree';
import {
  canAddMember,
  canChangePosition,
  canMoveMember,
  canRemoveMember,
  isSuperAdmin,
  isWriter,
  positionProblem,
} from '../../authz/rules';
import type { Actor, OrgTree, Person, Position } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { onMemberMoved } from './membership.hooks';
import type { AddMemberInput, MoveMemberInput } from './membership.validation';

const FORBIDDEN = 'You are not allowed to do this';

const personSelect = {
  id: true,
  systemRole: true,
  accountStatus: true,
  deletedAt: true,
  memberships: { select: { unitId: true, position: true } },
} as const;

type PersonRow = {
  id: string;
  systemRole: Person['systemRole'];
  accountStatus: Person['accountStatus'];
  deletedAt: Date | null;
  memberships: { unitId: string; position: Position }[];
};

const toPerson = (u: PersonRow): Person => ({
  id: u.id,
  systemRole: u.systemRole,
  accountStatus: u.accountStatus,
  deleted: u.deletedAt !== null,
  memberships: u.memberships.map((m) => ({ unitId: m.unitId, position: m.position })),
});

const membershipSelect = { id: true, userId: true, unitId: true, position: true } as const;

export type MembershipView = { id: string; userId: string; unitId: string; position: Position };

const view = (m: MembershipView): MembershipView => ({
  id: m.id,
  userId: m.userId,
  unitId: m.unitId,
  position: m.position,
});

/** Loads a membership and its person. 404 when either is missing. */
const load = async (id: string): Promise<{ membership: MembershipView; target: Person }> => {
  const membership = await prisma.membership.findUnique({ where: { id }, select: membershipSelect });
  if (!membership) throw new AppError(404, 'Membership not found');
  const user = await prisma.user.findUnique({ where: { id: membership.userId }, select: personSelect });
  if (!user) throw new AppError(404, 'Membership not found');
  return { membership, target: toPerson(user) };
};

/** Makes room for a new Head: the current Head of the unit becomes a plain member. Runs inside the transaction. */
const demoteCurrentHead = async (
  tx: Prisma.TransactionClient,
  actor: Actor,
  unitId: string,
  exceptMembershipId: string | null,
): Promise<void> => {
  const current = await tx.membership.findFirst({
    where: { unitId, position: 'HEAD', ...(exceptMembershipId ? { NOT: { id: exceptMembershipId } } : {}) },
    select: membershipSelect,
  });
  if (!current) return;
  await tx.membership.update({ where: { id: current.id }, data: { position: 'MEMBER' } });
  await writeAudit(tx, {
    entity: 'MEMBERSHIP',
    entityId: current.id,
    action: 'UPDATE',
    actorId: actor.id,
    changes: { before: { position: 'HEAD' }, after: { position: 'MEMBER' } },
    meta: { userId: current.userId, unitId, reason: 'REPLACED_BY_NEW_HEAD' },
  });
};

export const addMember = async (actor: Actor, tree: OrgTree, input: AddMemberInput): Promise<MembershipView> => {
  // ADR 0036: MANAGER only on Sales or BDT, no Head or Deputy on a department.
  const problem = tree.has(input.unitId) ? positionProblem(tree, input.unitId, input.position) : null;
  if (problem) throw new AppError(400, problem);
  // Scope first, so a caller outside the unit learns nothing about people or designations.
  if (
    !canAddMember(actor, tree, {
      unitId: input.unitId,
      target: null,
      position: input.position,
      designationValid: true,
    })
  ) {
    throw new AppError(403, FORBIDDEN);
  }
  const user = await prisma.user.findFirst({
    where: { id: input.userId, accountStatus: 'ACTIVE', deletedAt: null },
    select: personSelect,
  });
  if (!user) throw new AppError(404, 'User not found');
  const designation = await prisma.designation.findFirst({
    where: { id: input.designationId, isActive: true },
    select: { id: true },
  });
  if (!designation) throw new AppError(400, 'Choose an active designation');
  if (
    !canAddMember(actor, tree, {
      unitId: input.unitId,
      target: toPerson(user),
      position: input.position,
      designationValid: true,
    })
  ) {
    throw new AppError(403, FORBIDDEN);
  }

  const created = await prisma.$transaction(async (tx) => {
    if (input.position === 'HEAD') await demoteCurrentHead(tx, actor, input.unitId, null);
    const row = await tx.membership.create({
      data: { userId: input.userId, unitId: input.unitId, position: input.position, addedById: actor.id },
      select: membershipSelect,
    });
    await tx.user.update({ where: { id: input.userId }, data: { designationId: input.designationId } });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: row.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { unitId: row.unitId, position: row.position } },
      meta: { userId: row.userId, designationId: input.designationId, teamId: row.unitId },
    });
    return row;
  });
  invalidateOrgTree();
  return view(created);
};

export const changePosition = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  position: Position,
): Promise<MembershipView> => {
  const { membership, target } = await load(id);
  const problem = positionProblem(tree, membership.unitId, position);
  if (problem && position !== membership.position) throw new AppError(400, problem);
  if (!canChangePosition(actor, tree, target, membership, position)) throw new AppError(403, FORBIDDEN);

  const updated = await prisma.$transaction(async (tx) => {
    if (position === 'HEAD') await demoteCurrentHead(tx, actor, membership.unitId, membership.id);
    const row = await tx.membership.update({ where: { id }, data: { position }, select: membershipSelect });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { position: membership.position }, after: { position } },
      meta: { userId: membership.userId, unitId: membership.unitId },
    });
    return row;
  });
  invalidateOrgTree();
  return view(updated);
};

export const removeMember = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  const { membership, target } = await load(id);
  if (!canRemoveMember(actor, tree, target, membership)) throw new AppError(403, FORBIDDEN);

  await prisma.$transaction(async (tx) => {
    await tx.membership.delete({ where: { id } });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: id,
      action: 'DELETE',
      actorId: actor.id,
      changes: { before: { unitId: membership.unitId, position: membership.position }, after: null },
      meta: { userId: membership.userId },
    });
  });
  invalidateOrgTree();
};

/** The row keeps its id, so the member's history stays attached. */
export const moveMember = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  input: MoveMemberInput,
): Promise<MembershipView> => {
  const { membership, target } = await load(id);
  if (!canMoveMember(actor, tree, target, membership, input.unitId)) throw new AppError(403, FORBIDDEN);
  const dest = tree.get(input.unitId);
  if (!dest || !dest.isActive || dest.type !== 'TEAM') throw new AppError(400, 'Choose an open team');
  if (membership.position !== 'MEMBER') throw new AppError(400, 'Change the position to Member before moving');
  if (membership.unitId === input.unitId) throw new AppError(400, 'The member is already in this team');

  const moved = await prisma.$transaction(async (tx) => {
    const clash = await tx.membership.findFirst({
      where: { userId: membership.userId, unitId: input.unitId },
      select: { id: true },
    });
    if (clash) throw new AppError(409, 'The member already belongs to this team');
    const row = await tx.membership.update({
      where: { id },
      data: { unitId: input.unitId },
      select: membershipSelect,
    });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { unitId: membership.unitId }, after: { unitId: input.unitId } },
      meta: { userId: membership.userId, kind: 'MOVE' },
    });
    await onMemberMoved(tx, { userId: membership.userId, fromUnitId: membership.unitId, toUnitId: input.unitId });
    return row;
  });
  invalidateOrgTree();
  return view(moved);
};

export type CandidateView = { id: string; employeeId: string; fullName: string };

/** Search of active users for the add-member form. Only people who manage something may use it. */
export const searchCandidates = async (actor: Actor, q: string): Promise<CandidateView[]> => {
  const mayAdd = isSuperAdmin(actor) || (isWriter(actor) && actor.memberships.some((m) => m.position !== 'MEMBER'));
  if (!mayAdd) throw new AppError(403, FORBIDDEN);
  return prisma.user.findMany({
    where: {
      accountStatus: 'ACTIVE',
      deletedAt: null,
      OR: [
        { fullName: { contains: q, mode: 'insensitive' } },
        { employeeId: { contains: q, mode: 'insensitive' } },
      ],
    },
    select: { id: true, employeeId: true, fullName: true },
    orderBy: { fullName: 'asc' },
    take: 20,
  });
};
