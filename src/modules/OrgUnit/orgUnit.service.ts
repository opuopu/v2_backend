import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { invalidateOrgTree } from '../../authz/orgTree';
import {
  ancestorsOf,
  ADD_PEOPLE_ONLY,
  canAddPeople,
  canAddPeopleSomewhere,
  canAddPeopleTo,
  canAppointHead,
  canBlock,
  canChangeLead,
  canTakeLead,
  holdsOpsLinePost,
  canCreateDepartmentOrServiceLine,
  canCreateTeam,
  canEditDepartmentOrServiceLine,
  canEditDesignations,
  canEditTeam,
  canEditTeamProfiles,
  canMoveTeamProfiles,
  canSeeTeamPage,
  headsAbove,
  leadsTeam,
  isLive,
  isOpsLine,
  managesAnotherLine,
  isSuperAdmin,
  isWriter,
  departmentKindOf,
  mayHaveSeveralLeaders,
  manages,
  teamScope,
  unitParentProblem,
  type TeamScope,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { onMemberRemoved } from '../Membership/membership.hooks';
import { makeRoomForLeader, type AfterLeaderChange } from '../Membership/membership.service';
import { prisma } from '../../lib/prisma';
import { mustChangePasswordNow } from '../../lib/testAccounts';
import { listBaseWhere, OPEN_PROJECT_WHERE } from '../Project/project.service';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import type { ChangeLeadInput, CreateTeamInput, CreateUnitInput, MoveTeamInput, RenameUnitInput } from './orgUnit.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NAME_TAKEN = 'A unit with this name already exists here';
/** ADR 0081: the KAM sheet's Delivered By is matched to a team by name, so a team name is used once in the portal. */
export const TEAM_NAME_TAKEN = 'A team with this name already exists. Each team name is used once, so the KAM sheet matches one team.';
/** Closing a unit that still has active members or open child units is not specified: refused until decided. */
export const CLOSE_HAS_PROJECTS = (n: number) => `This unit still has ${n} running ${n === 1 ? 'project' : 'projects'}. Finish or move them first.`;
export const CLOSE_DEPARTMENT = 'Sales, Operation and BDT cannot be closed.';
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

/** ADR 0081: another open team (anywhere) already has this name, case and extra spaces ignored. */
const teamNameTaken = async (name: string, exceptId?: string): Promise<boolean> => {
  const found = await prisma.orgUnit.findFirst({
    where: { type: 'TEAM', isActive: true, name: { equals: name.trim().replace(/\s+/g, ' '), mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  return found !== null;
};

/**
 * ADR 0099: the sync looks in the saved name mappings before it compares team names, so an Operation team may not take a
 * name that a mapping already sends to another team: its orders would go to that other team.
 */
export const nameIsMapped = (team: string) => `The KAM sheet name you typed already goes to ${team}. Change that name mapping first.`;
const assertNotMapped = async (db: Pick<Prisma.TransactionClient, 'teamAlias'>, name: string, exceptId?: string): Promise<void> => {
  const alias = await db.teamAlias.findUnique({ where: { text: normaliseAliasText(name) }, select: { teamId: true, team: { select: { name: true } } } });
  if (alias && alias.teamId !== exceptId) throw new AppError(409, nameIsMapped(alias.team.name));
};

/**
 * The parent shape the tree allows (ADR 0036, 0081): a sub-department under Operation or Sales; a team under a
 * sub-department or directly under Sales or BDT.
 */
const checkParent = (tree: OrgTree, input: CreateUnitInput): void => {
  const problem = unitParentProblem(tree, input.type, input.type === 'DEPARTMENT' ? null : input.parentId);
  if (problem) throw new AppError(400, problem);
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
  if (input.type === 'TEAM' && (await teamNameTaken(input.name))) throw new AppError(409, TEAM_NAME_TAKEN);
  if (input.type === 'TEAM' && departmentKindOf(tree, input.parentId) === 'OPERATION') await assertNotMapped(prisma, input.name);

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

// ───────────────────────── One-step team and Lead (ADR 0036) ─────────────────────────

export const ONE_UNIT = 'This person already belongs to a unit';
const LEAD_NOT_FOUND = 'The chosen Lead is not an active user';

export type TeamWithLead = UnitView & { lead: { membershipId: string; userId: string } };

/** An active, not deleted user, or 404. */
const loadLead = async (db: Prisma.TransactionClient, userId: string): Promise<{ id: string }> => {
  const user = await db.user.findFirst({
    where: { id: userId, accountStatus: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!user) throw new AppError(404, LEAD_NOT_FOUND);
  return user;
};

/**
 * One unit per person. A new Lead may still hold one plain membership in a department or service line above the
 * team, for example the department an invite placed them in: that membership is moved out (the caller then adds the
 * Lead to the team). Any other membership (another team, a Head post, a unit elsewhere) refuses with ONE_UNIT.
 */
const moveUpFromAbove = async (
  tx: Prisma.TransactionClient,
  tree: OrgTree,
  actorId: string,
  userId: string,
  teamParentId: string | null,
  /** ADR 0116: what the person is being made, for the refusal ("Operations Manager", "Leader"). */
  role = 'Leader',
  /** ADR 0116: an Operations Manager appointment; a plain Member of one Operation team may be moved up. */
  opsManager: { moveFromTeam: boolean } | null = null,
): Promise<void> => {
  const own = await tx.membership.findMany({ where: { userId }, select: { id: true, unitId: true, position: true } });
  if (own.length === 0) return;
  const above = new Set(teamParentId ? ancestorsOf(tree, teamParentId).map((n) => n.id) : []);
  const only = own.length === 1 ? own[0] : null;
  const fromAbove = !!only && only.position === 'MEMBER' && above.has(only.unitId) && tree.get(only.unitId)?.type !== 'TEAM';
  const fromOpsTeam = !!opsManager && !!only && movableToManager(tree, only);
  if (!fromAbove && !(fromOpsTeam && opsManager.moveFromTeam)) {
    const name = (await tx.user.findUnique({ where: { id: userId }, select: { fullName: true } }))?.fullName ?? 'This person';
    throw new AppError(409, oneUnitText(tree, name, own, role), '', fromOpsTeam ? MOVE_FROM_TEAM : undefined);
  }
  await tx.membership.delete({ where: { id: only!.id } });
  if (fromOpsTeam) await onMemberRemoved(tx, { userId, unitId: only!.unitId, actorId });
  await writeAudit(tx, {
    entity: 'MEMBERSHIP',
    entityId: only!.id,
    action: 'DELETE',
    actorId,
    changes: { before: { unitId: only!.unitId, position: only!.position }, after: null },
    meta: { userId, reason: fromOpsTeam ? 'MOVED_UP_TO_MANAGER' : 'MOVED_TO_LEAD_TEAM' },
  });
};

/** ADR 0116: the error code that lets the page offer "Move up": the person is a plain Member of one Operation team. */
export const MOVE_FROM_TEAM = 'MOVE_FROM_TEAM';

const movableToManager = (tree: OrgTree, m: { unitId: string; position: string }): boolean =>
  m.position === 'MEMBER' && tree.get(m.unitId)?.type === 'TEAM' && departmentKindOf(tree, m.unitId) === 'OPERATION';

const UNIT_WORD = { TEAM: 'team', SERVICE_LINE: 'service line', DEPARTMENT: 'department' } as const;

/** What a membership is called: a Leader of a team, an Operations Manager of a service line, a Head of a department. */
const positionWord = (tree: OrgTree, m: { unitId: string; position: string }): string => {
  if (m.position === 'MEMBER') return 'Member';
  if (m.position === 'DEPUTY') return 'Deputy';
  if (m.position === 'MANAGER') return 'Manager';
  const type = tree.get(m.unitId)?.type;
  return type === 'SERVICE_LINE' ? 'Operations Manager' : type === 'DEPARTMENT' ? 'Head' : 'Leader';
};

/**
 * ADR 0116: the one-unit refusal says where the person is and what to do, for example
 * "Md Nur Mohammod is a Member of Binary Bards. Remove them from that team first, then make them Operations Manager."
 */
export const oneUnitText = (tree: OrgTree, name: string, own: { unitId: string; position: string }[], role: string): string => {
  const unitName = (id: string) => tree.get(id)?.name ?? 'another unit';
  if (own.length === 1) {
    const m = own[0];
    const word = UNIT_WORD[tree.get(m.unitId)?.type ?? 'TEAM'];
    const article = /^[AEIOU]/.test(positionWord(tree, m)) ? 'an' : 'a';
    return `${name} is ${article} ${positionWord(tree, m)} of ${unitName(m.unitId)}. Remove them from that ${word} first, then make them ${role}.`;
  }
  const places = own.map((m) => `${unitName(m.unitId)} (${positionWord(tree, m)})`).join(', ');
  return `${name} is already in ${places}. Remove them from those units first, then make them ${role}.`;
};

/**
 * Creates the team and its Lead (HEAD membership) in one transaction. The one-unit-per-person rule holds, so the Lead
 * is always someone in no team yet: Super Admin only (ADR 0102 §9). A Manager creates the team empty (`createUnit`),
 * moves a member in and makes them the Lead.
 */
export const createTeam = async (actor: Actor, tree: OrgTree, input: CreateTeamInput): Promise<TeamWithLead> => {
  const problem = unitParentProblem(tree, 'TEAM', input.parentId);
  if (problem) throw new AppError(400, problem);
  if (!canCreateTeam(actor, tree, input.parentId)) throw new AppError(403, FORBIDDEN);
  if (!canAddPeople(actor)) throw new AppError(403, ADD_PEOPLE_ONLY);
  if (await nameTaken(input.parentId, input.name)) throw new AppError(409, NAME_TAKEN);
  if (await teamNameTaken(input.name)) throw new AppError(409, TEAM_NAME_TAKEN);
  if (departmentKindOf(tree, input.parentId) === 'OPERATION') await assertNotMapped(prisma, input.name);

  const result = await prisma.$transaction(async (tx) => {
    await loadLead(tx, input.leadUserId);
    await moveUpFromAbove(tx, tree, actor.id, input.leadUserId, input.parentId);
    const team = await tx.orgUnit.create({
      data: { name: input.name, type: 'TEAM', parentId: input.parentId, departmentKind: null },
      select: unitSelect,
    });
    const lead = await tx.membership.create({
      data: { userId: input.leadUserId, unitId: team.id, position: 'HEAD', addedById: actor.id },
      select: { id: true, userId: true },
    });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: team.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { ...team, leadUserId: lead.userId } },
    });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: lead.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { unitId: team.id, position: 'HEAD' } },
      meta: { userId: lead.userId, reason: 'TEAM_CREATED', teamId: team.id },
    });
    return { ...team, lead: { membershipId: lead.id, userId: lead.userId } };
  });
  invalidateOrgTree();
  return result;
};

/**
 * Makes `userId` the team's Lead. The old Lead stays in the team as a member; on a Sales team (ADR 0099) the old Leads
 * stay Leads and this person becomes one more. The new Lead is either a member of
 * this team already or, for the Super Admin only (ADR 0102 §9), someone in no team yet (one unit per person).
 */
export const changeLead = async (
  actor: Actor,
  tree: OrgTree,
  teamId: string,
  input: ChangeLeadInput,
): Promise<TeamWithLead> => {
  const team = tree.get(teamId);
  // ADR 0106: the Super Admin adds a Manager to an Operation service line here too; it may have several.
  const line = isOpsLine(tree, teamId);
  if (!team || (team.type !== 'TEAM' && !line)) throw new AppError(404, 'Team not found');
  if (!team.isActive) throw new AppError(400, line ? 'This service line is closed' : 'This team is closed');
  if (line ? !canAddPeople(actor) : !canChangeLead(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  // ADR 0146 "Take the lead": the line's Head makes themself the team's Lead; nobody else names themself.
  const self = input.userId === actor.id;
  if (self) {
    if (actor.memberships.some((m) => m.unitId === teamId && m.position === 'HEAD')) throw new AppError(400, 'You are already the Lead');
    if (!canTakeLead(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  }

  let afterCommit: AfterLeaderChange = async () => undefined;
  const result = await prisma.$transaction(async (tx) => {
    // Before anything about the person is said, so a refused caller learns nothing.
    if (!self && !canAddPeople(actor) && !(await tx.membership.findFirst({ where: { userId: input.userId, unitId: teamId }, select: { id: true } }))) {
      throw new AppError(403, ADD_PEOPLE_ONLY);
    }
    await loadLead(tx, input.userId);
    const own = await tx.membership.findMany({
      where: { userId: input.userId },
      select: { id: true, unitId: true, position: true },
    });
    const here = own.find((m) => m.unitId === teamId);
    if (own.length > 0 && !here && !managesAnotherLine(tree, { memberships: own }, teamId, 'HEAD')) {
      await moveUpFromAbove(tx, tree, actor.id, input.userId, team.parentId, line ? 'Operations Manager' : 'Leader', line ? { moveFromTeam: input.moveFromTeam === true } : null);
    }
    if (here?.position === 'HEAD') throw new AppError(400, 'This person is already the Lead');

    const current = mayHaveSeveralLeaders(tree, teamId)
      ? null
      : await tx.membership.findFirst({
          where: { unitId: teamId, position: 'HEAD' },
          select: { id: true, userId: true },
        });
    // ADR 0146: the same hand-over as Settings › People: open Lead tickets, backups and client chats move to the new
    // Lead, and a Manager who led the team leaves it instead of becoming a plain member. With no Head yet, the new Lead
    // joins the team's client chats right after the commit.
    if (current || team.type === 'TEAM') afterCommit = await makeRoomForLeader(tx, actor, tree, teamId, 'HEAD', here?.id ?? null, input.userId);
    const lead = here
      ? await tx.membership.update({ where: { id: here.id }, data: { position: 'HEAD' }, select: { id: true, userId: true } })
      : await tx.membership.create({
          data: { userId: input.userId, unitId: teamId, position: 'HEAD', addedById: actor.id },
          select: { id: true, userId: true },
        });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: teamId,
      action: 'LEAD_CHANGE',
      actorId: actor.id,
      changes: { before: { leadUserId: current?.userId ?? null }, after: { leadUserId: lead.userId } },
      meta: { membershipId: lead.id, previousMembershipId: current?.id ?? null, teamId },
    });
    const unit = await tx.orgUnit.findUniqueOrThrow({ where: { id: teamId }, select: unitSelect });
    return { ...unit, lead: { membershipId: lead.id, userId: lead.userId } };
  });
  invalidateOrgTree();
  await afterCommit();
  return result;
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
  if (before.type === 'TEAM' && (await teamNameTaken(input.name, id))) throw new AppError(409, TEAM_NAME_TAKEN);
  const opsTeam = before.type === 'TEAM' && departmentKindOf(tree, id) === 'OPERATION';
  if (opsTeam) await assertNotMapped(prisma, input.name, id);

  const unit = await prisma.$transaction(async (tx) => {
    const updated = await tx.orgUnit.update({ where: { id }, data: { name: input.name }, select: unitSelect });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { name: before.name }, after: { name: updated.name } },
    });
    // ADR 0099: the KAM sheet may keep the old name for a while, so it keeps matching this team.
    const oldText = normaliseAliasText(before.name);
    if (opsTeam && oldText !== normaliseAliasText(input.name) && !(await tx.teamAlias.findUnique({ where: { text: oldText }, select: { id: true } }))) {
      const alias = await tx.teamAlias.create({ data: { text: oldText, teamId: id, createdById: actor.id }, select: { id: true } });
      await writeAudit(tx, { entity: 'TEAM_ALIAS', entityId: alias.id, action: 'CREATE', actorId: actor.id, changes: { text: oldText, teamId: id }, meta: { reason: 'TEAM_RENAMED' } });
    }
    return updated;
  });
  invalidateOrgTree();
  return unit;
};

export const closeUnit = async (actor: Actor, tree: OrgTree, id: string): Promise<UnitView> => {
  const before = await loadForEdit(actor, tree, id);
  if (!before.isActive) throw new AppError(400, 'This unit is already closed');
  if (before.type === 'DEPARTMENT') throw new AppError(400, CLOSE_DEPARTMENT);

  const unit = await prisma.$transaction(async (tx) => {
    // Checked inside the transaction so a member or child added meanwhile is not missed.
    const [members, children] = await Promise.all([
      tx.membership.count({ where: { unitId: id, user: { accountStatus: 'ACTIVE', deletedAt: null } } }),
      tx.orgUnit.count({ where: { parentId: id, isActive: true } }),
    ]);
    if (members > 0 || children > 0) throw new AppError(409, CLOSE_BLOCKED);
    // ADR 0099: running projects of the current KAM tab, the same set as the Projects list.
    const projects = before.type === 'TEAM' ? await tx.project.count({ where: { AND: [listBaseWhere(), OPEN_PROJECT_WHERE, { OR: [{ teamId: id }, { profile: { salesTeamId: id } }] }] } }) : 0;
    if (projects > 0) throw new AppError(409, CLOSE_HAS_PROJECTS(projects));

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

// ───────────────────────── Move a team, reopen a unit (ADR 0099) ─────────────────────────

export const MOVE_SAME_DEPARTMENT = 'A team can only move inside its own department.';

/** Super Admin moves a team to another sub-department of its department, or directly under it. People and projects stay with it. */
export const moveTeam = async (actor: Actor, tree: OrgTree, id: string, input: MoveTeamInput): Promise<UnitView> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  const before = await prisma.orgUnit.findUnique({ where: { id }, select: unitSelect });
  if (!before || before.type !== 'TEAM') throw new AppError(404, 'Team not found');
  if (!before.isActive) throw new AppError(400, 'This team is closed');
  const problem = unitParentProblem(tree, 'TEAM', input.parentId);
  if (problem) throw new AppError(400, problem);
  if (departmentKindOf(tree, input.parentId) !== departmentKindOf(tree, id)) throw new AppError(400, MOVE_SAME_DEPARTMENT);
  if (before.parentId === input.parentId) throw new AppError(400, 'The team is already there');
  if (await nameTaken(input.parentId, before.name, id)) throw new AppError(409, NAME_TAKEN);

  const unit = await prisma.$transaction(async (tx) => {
    const updated = await tx.orgUnit.update({ where: { id }, data: { parentId: input.parentId }, select: unitSelect });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { parentId: before.parentId }, after: { parentId: input.parentId } },
      meta: { kind: 'MOVE', teamId: id },
    });
    return updated;
  });
  invalidateOrgTree();
  return unit;
};

/** Super Admin opens a closed unit again, as it was. Its parent must be open. */
export const reopenUnit = async (actor: Actor, tree: OrgTree, id: string): Promise<UnitView> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  const before = await prisma.orgUnit.findUnique({ where: { id }, select: unitSelect });
  if (!before) throw new AppError(404, 'Unit not found');
  if (before.isActive) throw new AppError(400, 'This unit is already open');
  const problem = unitParentProblem(tree, before.type, before.parentId);
  if (problem) throw new AppError(400, problem);
  if (before.type === 'TEAM' && (await teamNameTaken(before.name, id))) throw new AppError(409, TEAM_NAME_TAKEN);
  if (before.type === 'TEAM' && departmentKindOf(tree, id) === 'OPERATION') await assertNotMapped(prisma, before.name, id);

  const unit = await prisma.$transaction(async (tx) => {
    const updated = await tx.orgUnit.update({ where: { id }, data: { isActive: true }, select: unitSelect });
    await writeAudit(tx, {
      entity: 'ORG_UNIT',
      entityId: id,
      action: 'STATUS_CHANGE',
      actorId: actor.id,
      changes: { before: { isActive: false }, after: { isActive: true } },
    });
    return updated;
  });
  invalidateOrgTree();
  return unit;
};

export type ClosedUnit = { id: string; name: string; type: UnitView['type']; parentId: string | null; parentName: string | null; canReopen: boolean };

/** The closed units, for the Super Admin's Reopen list. `canReopen` is false while the parent is closed too. */
export const listClosedUnits = async (actor: Actor): Promise<ClosedUnit[]> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, FORBIDDEN);
  const rows = await prisma.orgUnit.findMany({
    where: { isActive: false },
    select: { id: true, name: true, type: true, parentId: true, parent: { select: { name: true, isActive: true } } },
    orderBy: { name: 'asc' },
  });
  return rows.map(({ parent, ...u }) => ({ ...u, parentName: parent?.name ?? null, canReopen: !parent || parent.isActive }));
};

// ───────────────────────── Tree with members ─────────────────────────

export type TreeMember = {
  membershipId: string;
  userId: string;
  name: string;
  employeeId: string | null;
  designation: string | null;
  position: 'HEAD' | 'DEPUTY' | 'MEMBER' | 'MANAGER';
  status: 'ACTIVE' | 'BLOCKED' | 'MUST_CHANGE_PASSWORD';
  mustChangePassword: boolean;
  lastLoginAt: Date | null;
  /** Block, unblock, reset password and permanent delete are allowed for the caller (ADR 0036 member rule). */
  canManage: boolean;
  /** Only filled for Super Admin and for people allowed to manage this member. */
  email: string | null;
  /** ADR 0146: Head of this team and also an Operations Manager (Head or Deputy of an Operation service line). */
  alsoManager: boolean;
};

export type TreeUnit = UnitView & {
  /** ADR 0099: the department this unit sits in, also when that department is outside the caller's view. */
  side: UnitView['departmentKind'];
  canManage: boolean;
  /** Add a team under this sub-department. */
  canAddTeam: boolean;
  /** Add a sub-department under this department (Super Admin). */
  canAddSubDepartment: boolean;
  /** Rename or close this unit. */
  canEdit: boolean;
  /** Appoint or change the Leader or Manager of this unit. */
  canAppointHead: boolean;
  /** Change this team's Lead with the one-step route (ADR 0036). */
  canChangeLead: boolean;
  /** ADR 0146: the caller (Head of this team's Operation line) may make themself its Lead. */
  canTakeLead: boolean;
  /** ADR 0099: a Sales team may have several leaders. */
  severalLeaders: boolean;
  /** ADR 0099: move this team to another sub-department (Super Admin). */
  canMove: boolean;
  /** ADR 0099: close this unit. The three departments never close. */
  canClose: boolean;
  /** Remove people from, or move people out of, this unit. */
  canRemoveMembers: boolean;
  /** ADR 0112: bring a new person into this unit (Super Admin, a Manager above the team, the team's Leader). */
  canAddMembers: boolean;
  /** ADR 0077: the actor leads this team, so may remove its plain members (not move them). */
  canRemoveTeamMembers: boolean;
  /** Teams in a Sales department: move profiles into this team (Super Admin or Sales Manager). */
  canMoveProfiles: boolean;
  /** Teams in a Sales department: add and remove this team's profiles. */
  canEditProfiles: boolean;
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
  /** ADR 0112: may add people to at least one unit. */
  canAddPeople: boolean;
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
          user: {
            select: {
              id: true,
              employeeId: true,
              email: true,
              fullName: true,
              systemRole: true,
              accountStatus: true,
              mustChangePassword: true,
              isTest: true,
              lastLoginAt: true,
              designation: { select: { name: true } },
              memberships: { select: { unitId: true, position: true } },
            },
          },
        },
      },
    },
    orderBy: { name: 'asc' },
  });

  const rank = { MANAGER: 0, HEAD: 0, DEPUTY: 1, MEMBER: 2 } as const;
  const units: TreeUnit[] = rows.map(({ memberships, ...unit }) => ({
    ...unit,
    side: departmentKindOf(tree, unit.id),
    canManage: manages(actor, tree, unit.id),
    canAddTeam: unit.type !== 'TEAM' && canCreateTeam(actor, tree, unit.id),
    canAddSubDepartment:
      // ADR 0081: Operation and Sales may have sub-departments; BDT has teams only.
      unit.type === 'DEPARTMENT' && (unit.departmentKind === 'OPERATION' || unit.departmentKind === 'SALES') && canCreateDepartmentOrServiceLine(actor),
    canEdit: canEdit(actor, tree, unit),
    canAppointHead: canAppointHead(actor, tree, unit.id),
    canChangeLead: canChangeLead(actor, tree, unit.id),
    canTakeLead: unit.type === 'TEAM' && canTakeLead(actor, tree, unit.id),
    severalLeaders: mayHaveSeveralLeaders(tree, unit.id),
    canMove: unit.type === 'TEAM' && isSuperAdmin(actor),
    canClose: unit.type !== 'DEPARTMENT' && canEdit(actor, tree, unit),
    canRemoveMembers: headsAbove(actor, tree, unit.id),
    canAddMembers: canAddPeopleTo(actor, tree, unit.id),
    canRemoveTeamMembers: unit.type === 'TEAM' && leadsTeam(actor, tree, unit.id),
    canMoveProfiles: unit.type === 'TEAM' && canMoveTeamProfiles(actor, tree, unit.id),
    canEditProfiles: unit.type === 'TEAM' && canEditTeamProfiles(actor, tree, unit.id),
    members: memberships
      .map((m) => {
        const u = m.user;
        const canManageMember = canBlock(actor, tree, {
          id: u.id,
          systemRole: u.systemRole,
          accountStatus: u.accountStatus,
          deleted: false,
          memberships: u.memberships,
        });
        const seeIdentity = canManageMember || isSuperAdmin(actor);
        return {
          membershipId: m.id,
          userId: u.id,
          name: u.fullName,
          employeeId: seeIdentity ? u.employeeId : null,
          email: seeIdentity ? u.email : null,
          designation: u.designation?.name ?? null,
          position: m.position,
          status: (u.accountStatus === 'BLOCKED'
            ? 'BLOCKED'
            : mustChangePasswordNow(u)
              ? 'MUST_CHANGE_PASSWORD'
              : 'ACTIVE') as TreeMember['status'],
          mustChangePassword: mustChangePasswordNow(u),
          lastLoginAt: u.lastLoginAt,
          canManage: canManageMember,
          alsoManager: m.position === 'HEAD' && holdsOpsLinePost(tree, u.memberships),
        };
      })
      .sort((a, b) => rank[a.position] - rank[b.position] || a.name.localeCompare(b.name)),
  }));

  const superAdmin = isSuperAdmin(actor);
  const runsAs = (types: string[]) =>
    superAdmin || actor.memberships.some((m) => (m.position === 'HEAD' || m.position === 'MANAGER') && types.includes(tree.get(m.unitId)?.type ?? ''));
  const leadsScope = runsAs(HEAD_SCOPE_TYPES);
  // ADR 0112: a team's Leader blocks and deletes their own members too.
  const leadsTeamOrScope = runsAs([...HEAD_SCOPE_TYPES, 'TEAM']);
  const me: TreeMe = {
    systemRole: actor.systemRole,
    canInvite: canAddPeople(actor),
    canListUsers: superAdmin || actor.memberships.some((m) => m.position !== 'MEMBER'),
    canBlock: leadsTeamOrScope && isWriter(actor),
    canGrantTools: leadsScope && isWriter(actor),
    canRestore: superAdmin,
    canEditDesignations: canEditDesignations(actor),
    canCreateDepartment: canCreateDepartmentOrServiceLine(actor),
    canAddPeople: canAddPeopleSomewhere(actor, tree),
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
