import AppError from '../../errors/AppError';
import { invalidateOrgTree } from '../../authz/orgTree';
import {
  canAppointHead,
  canCreateDepartmentOrServiceLine,
  canCreateTeam,
  canEditDepartmentOrServiceLine,
  canEditDesignations,
  canEditTeam,
  canSeeTeamPage,
  headsAbove,
  isLive,
  isSuperAdmin,
  isWriter,
  manages,
  teamScope,
  type TeamScope,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type { CreateUnitInput, RenameUnitInput } from './orgUnit.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NAME_TAKEN = 'A unit with this name already exists here';
/** Closing a unit that still has active members or open child units is not specified: refused until decided. */
export const CLOSE_BLOCKED = 'This unit still has active members or open units below it';

const unitSelect = {
  id: true,
  name: true,
  type: true,
  departmentKind: true,
  parentId: true,
  isActive: true,
} as const;

export type UnitView = {
  id: string;
  name: string;
  type: 'DEPARTMENT' | 'SERVICE_LINE' | 'TEAM';
  departmentKind: 'SALES' | 'OPERATION' | 'BDT' | null;
  parentId: string | null;
  isActive: boolean;
};

const nameTaken = async (parentId: string | null, name: string, exceptId?: string): Promise<boolean> => {
  const found = await prisma.orgUnit.findFirst({
    where: { parentId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  return found !== null;
};

/** The parent shape the tree allows (ADR 0018): a sub-department (service line) under any department; a team under a sub-department. */
const checkParent = (tree: OrgTree, input: CreateUnitInput): void => {
  if (input.type === 'DEPARTMENT') return;
  const parent = tree.get(input.parentId);
  if (!parent || !parent.isActive) throw new AppError(400, 'The parent unit does not exist or is closed');
  if (input.type === 'SERVICE_LINE') {
    if (parent.type !== 'DEPARTMENT') throw new AppError(400, "A sub-department's parent must be a department");
    return;
  }
  if (parent.type !== 'SERVICE_LINE') throw new AppError(400, "A team's parent must be a sub-department");
};

export const createUnit = async (actor: Actor, tree: OrgTree, input: CreateUnitInput): Promise<UnitView> => {
  checkParent(tree, input);
  const allowed =
    input.type === 'TEAM'
      ? canCreateTeam(actor, tree, input.parentId)
      : canCreateDepartmentOrServiceLine(actor);
  if (!allowed) throw new AppError(403, FORBIDDEN);

  const parentId = input.type === 'DEPARTMENT' ? null : input.parentId;
  const departmentKind = input.type === 'DEPARTMENT' ? input.departmentKind : null;
  if (departmentKind) {
    const existing = await prisma.orgUnit.findFirst({ where: { departmentKind }, select: { id: true } });
    if (existing) throw new AppError(409, 'This department already exists');
  }
  if (await nameTaken(parentId, input.name)) throw new AppError(409, NAME_TAKEN);

  const unit = await prisma.$transaction(async (tx) => {
    const created = await tx.orgUnit.create({
      data: { name: input.name, type: input.type, parentId, departmentKind },
      select: unitSelect,
    });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: created.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { ...created } },
    });
    return created;
  });
  invalidateOrgTree();
  return unit;
};

/** Departments and service lines by Super Admin; teams by whoever manages the unit above. */
const canEdit = (actor: Actor, tree: OrgTree, unit: UnitView): boolean =>
  unit.type === 'TEAM' ? canEditTeam(actor, tree, unit.id) : canEditDepartmentOrServiceLine(actor);

const loadForEdit = async (actor: Actor, tree: OrgTree, id: string): Promise<UnitView> => {
  const unit = await prisma.orgUnit.findUnique({ where: { id }, select: unitSelect });
  if (!unit) throw new AppError(404, 'Unit not found');
  if (!canEdit(actor, tree, unit)) throw new AppError(403, FORBIDDEN);
  return unit;
};

export const renameUnit = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  input: RenameUnitInput,
): Promise<UnitView> => {
  const before = await loadForEdit(actor, tree, id);
  if (before.name === input.name) return before;
  if (await nameTaken(before.parentId, input.name, id)) throw new AppError(409, NAME_TAKEN);

  const unit = await prisma.$transaction(async (tx) => {
    const updated = await tx.orgUnit.update({ where: { id }, data: { name: input.name }, select: unitSelect });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { name: before.name }, after: { name: updated.name } },
    });
    return updated;
  });
  invalidateOrgTree();
  return unit;
};

export const closeUnit = async (actor: Actor, tree: OrgTree, id: string): Promise<UnitView> => {
  const before = await loadForEdit(actor, tree, id);
  if (!before.isActive) throw new AppError(400, 'This unit is already closed');

  const unit = await prisma.$transaction(async (tx) => {
    // Checked inside the transaction so a member or child added meanwhile is not missed.
    const [members, children] = await Promise.all([
      tx.membership.count({ where: { unitId: id, user: { accountStatus: 'ACTIVE', deletedAt: null } } }),
      tx.orgUnit.count({ where: { parentId: id, isActive: true } }),
    ]);
    if (members > 0 || children > 0) throw new AppError(409, CLOSE_BLOCKED);

    const updated = await tx.orgUnit.update({ where: { id }, data: { isActive: false }, select: unitSelect });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: id,
      action: 'STATUS_CHANGE',
      actorId: actor.id,
      changes: { before: { isActive: true }, after: { isActive: false } },
    });
    return updated;
  });
  invalidateOrgTree();
  return unit;
};

// ───────────────────────── Tree with members ─────────────────────────

export type TreeMember = {
  membershipId: string;
  userId: string;
  name: string;
  employeeId: string;
  designation: string | null;
  position: 'HEAD' | 'DEPUTY' | 'MEMBER';
};

export type TreeUnit = UnitView & {
  canManage: boolean;
  /** Add a team under this sub-department. */
  canAddTeam: boolean;
  /** Add a sub-department under this department (Super Admin). */
  canAddSubDepartment: boolean;
  /** Rename or close this unit. */
  canEdit: boolean;
  /** Appoint or change the Leader or Manager of this unit. */
  canAppointHead: boolean;
  /** Remove people from, or move people out of, this unit. */
  canRemoveMembers: boolean;
  members: TreeMember[];
};

/** Coarse flags for the department and sub-department screens. Each write still checks its own rule. */

/** Coarse flags the frontend uses only to hide actions. Every write still checks its own rule. */
export type TreeMe = {
  systemRole: Actor['systemRole'];
  canInvite: boolean;
  canListUsers: boolean;
  canBlock: boolean;
  canGrantTools: boolean;
  canRestore: boolean;
  canEditDesignations: boolean;
  /** Create a department (Super Admin). */
  canCreateDepartment: boolean;
};

const HEAD_SCOPE_TYPES = ['DEPARTMENT', 'SERVICE_LINE'];

export type OrgTreeViewResult = {
  me: TreeMe;
  units: TreeUnit[];
  superAdmins: { id: string; name: string; employeeId: string }[];
};

/**
 * Every open unit with its current members, and what the caller may do. Safe fields only.
 * With a scope, only the units in scope are kept; a kept unit whose parent is dropped gets parentId null,
 * and superAdmins is filled only when the scope covers everything. Per-unit flags are unchanged.
 */
export const getOrgTreeView = async (actor: Actor, tree: OrgTree, scope?: TeamScope): Promise<OrgTreeViewResult> => {
  if (!isLive(actor)) throw new AppError(403, FORBIDDEN);

  const rows = await prisma.orgUnit.findMany({
    where: { isActive: true },
    select: {
      ...unitSelect,
      memberships: {
        where: { user: { deletedAt: null } },
        select: {
          id: true,
          position: true,
          user: { select: { id: true, employeeId: true, fullName: true, designation: { select: { name: true } } } },
        },
      },
    },
    orderBy: { name: 'asc' },
  });

  const rank = { HEAD: 0, DEPUTY: 1, MEMBER: 2 } as const;
  const units: TreeUnit[] = rows.map(({ memberships, ...unit }) => ({
    ...unit,
    canManage: manages(actor, tree, unit.id),
    canAddTeam: unit.type === 'SERVICE_LINE' && canCreateTeam(actor, tree, unit.id),
    canAddSubDepartment: unit.type === 'DEPARTMENT' && canCreateDepartmentOrServiceLine(actor),
    canEdit: canEdit(actor, tree, unit),
    canAppointHead: canAppointHead(actor, tree, unit.id),
    canRemoveMembers: headsAbove(actor, tree, unit.id),
    members: memberships
      .map((m) => ({
        membershipId: m.id,
        userId: m.user.id,
        name: m.user.fullName,
        employeeId: m.user.employeeId,
        designation: m.user.designation?.name ?? null,
        position: m.position,
      }))
      .sort((a, b) => rank[a.position] - rank[b.position] || a.name.localeCompare(b.name)),
  }));

  const superAdmin = isSuperAdmin(actor);
  const leadsScope =
    superAdmin ||
    actor.memberships.some((m) => m.position === 'HEAD' && HEAD_SCOPE_TYPES.includes(tree.get(m.unitId)?.type ?? ''));
  const me: TreeMe = {
    systemRole: actor.systemRole,
    canInvite: units.some((u) => u.canManage),
    canListUsers: superAdmin || actor.memberships.some((m) => m.position !== 'MEMBER'),
    canBlock: leadsScope && isWriter(actor),
    canGrantTools: leadsScope && isWriter(actor),
    canRestore: superAdmin,
    canEditDesignations: canEditDesignations(actor),
    canCreateDepartment: canCreateDepartmentOrServiceLine(actor),
  };
  if (scope && !scope.all) {
    const kept = units.filter((u) => scope.unitIds.has(u.id));
    const keptIds = new Set(kept.map((u) => u.id));
    const scoped = kept.map((u) => (u.parentId && !keptIds.has(u.parentId) ? { ...u, parentId: null } : u));
    return { me, units: scoped, superAdmins: [] };
  }
  const admins = await prisma.user.findMany({
    where: { systemRole: 'SUPER_ADMIN', deletedAt: null },
    select: { id: true, fullName: true, employeeId: true },
    orderBy: { fullName: 'asc' },
  });
  const superAdmins = admins.map((a) => ({ id: a.id, name: a.fullName, employeeId: a.employeeId }));
  return { me, units, superAdmins };
};

/** The Team page (client decision 2026-11-28): the tree cut down to what the caller may see. */
export const getTeamView = async (actor: Actor, tree: OrgTree): Promise<OrgTreeViewResult> => {
  if (!canSeeTeamPage(actor, tree)) throw new AppError(403, FORBIDDEN);
  return getOrgTreeView(actor, tree, teamScope(actor, tree));
};
