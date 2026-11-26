// Authorization rules: pure functions over the caller, the org tree and plain targets.
// No database and no Prisma import. Source: docs/04-architecture/permission-spec.md.
//
// Every case the spec marks Undecided (U-01 to U-34) is refused until the client answers.
// Those spots carry a `U-xx: undecided, denied until decided` comment so they are easy to find.

import type {
  Actor,
  ChatRole,
  ConversationRef,
  DepartmentKind,
  IssueRef,
  MembershipRef,
  MessageRef,
  OrgNode,
  OrgTree,
  Person,
  Position,
  ProjectRef,
  ToolPermission,
  UnitType,
} from './types';

// ───────────────────────── Basics ─────────────────────────

const RANK: Record<Position, number> = { HEAD: 0, DEPUTY: 1, MEMBER: 2 };
const RESTORE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/** ACTIVE and not soft-deleted. */
export const isLive = (p: Person): boolean => p.accountStatus === 'ACTIVE' && !p.deleted;

/** May change anything at all. A Viewer never may. */
export const isWriter = (a: Actor): boolean => isLive(a) && a.systemRole !== 'VIEWER';

export const isSuperAdmin = (a: Actor): boolean => isLive(a) && a.systemRole === 'SUPER_ADMIN';

/** The unit and every unit above it, nearest first. Unknown ids give an empty list. */
export const ancestorsOf = (tree: OrgTree, unitId: string): OrgNode[] => {
  const out: OrgNode[] = [];
  const seen = new Set<string>();
  let current = tree.get(unitId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    out.push(current);
    current = current.parentId ? tree.get(current.parentId) : undefined;
  }
  return out;
};

export const isAtOrBelow = (tree: OrgTree, unitId: string, ancestorId: string): boolean =>
  ancestorsOf(tree, unitId).some((u) => u.id === ancestorId);

export const departmentKindOf = (tree: OrgTree, unitId: string): DepartmentKind | null =>
  ancestorsOf(tree, unitId).find((u) => u.type === 'DEPARTMENT')?.departmentKind ?? null;

const unitOf = (tree: OrgTree, m: MembershipRef): OrgNode | undefined => tree.get(m.unitId);

const headMemberships = (actor: Actor, tree: OrgTree, types: UnitType[]): MembershipRef[] =>
  actor.memberships.filter((m) => {
    const u = unitOf(tree, m);
    return m.position === 'HEAD' && !!u && types.includes(u.type);
  });

const isHeadOfDepartment = (actor: Actor, tree: OrgTree, kind: DepartmentKind): boolean =>
  actor.memberships.some((m) => {
    const u = unitOf(tree, m);
    return m.position === 'HEAD' && u?.type === 'DEPARTMENT' && u.departmentKind === kind;
  });

/** The actor's membership `own` sits strictly above `target` in the tree (position rule 3). */
const outranks = (tree: OrgTree, own: MembershipRef, target: MembershipRef): boolean => {
  if (own.position === 'MEMBER') return false;
  if (!isAtOrBelow(tree, target.unitId, own.unitId)) return false;
  if (target.unitId === own.unitId) return RANK[own.position] < RANK[target.position];
  return true;
};

// ───────────────────────── manages ─────────────────────────

/** Super Admin, or HEAD or DEPUTY of the unit or any unit above it. */
export const manages = (actor: Actor, tree: OrgTree, unitId: string | null): boolean => {
  if (!isWriter(actor) || !unitId || !tree.has(unitId)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  const above = new Set(ancestorsOf(tree, unitId).map((u) => u.id));
  return actor.memberships.some((m) => m.position !== 'MEMBER' && above.has(m.unitId));
};

// ───────────────────────── Departments, service lines, teams ─────────────────────────

export const canCreateDepartmentOrServiceLine = (actor: Actor): boolean => isSuperAdmin(actor);

/** Rename or deactivate a department or service line. */
export const canEditDepartmentOrServiceLine = (actor: Actor): boolean =>
  // U-01: undecided, denied until decided (Ops Head renaming a service line).
  isSuperAdmin(actor);

/** Create a team under a service line or the Sales department. */
export const canCreateTeam = (actor: Actor, tree: OrgTree, parentId: string): boolean => {
  const parent = tree.get(parentId);
  if (!parent || !parent.isActive) return false;
  const validParent =
    parent.type === 'SERVICE_LINE' ||
    (parent.type === 'DEPARTMENT' && parent.departmentKind === 'SALES');
  return validParent && manages(actor, tree, parentId);
};

/** Rename or close a team: only someone who manages the unit above it. */
export const canEditTeam = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  const team = tree.get(teamId);
  if (!team || team.type !== 'TEAM' || !team.parentId) return false;
  return manages(actor, tree, team.parentId);
};

// ───────────────────────── Position rules ─────────────────────────

/** Position rules 2 and 5: Head of the parent unit, or Super Admin; sales team Heads by Super Admin only. */
export const canAppointHead = (actor: Actor, tree: OrgTree, unitId: string): boolean => {
  if (!isWriter(actor)) return false;
  const unit = tree.get(unitId);
  if (!unit) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (!unit.parentId) return false;
  if (unit.type === 'TEAM' && departmentKindOf(tree, unitId) === 'SALES') return false;
  // U-02: undecided, denied until decided (Ops Head appointing a Team Leader two levels down).
  return actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === unit.parentId);
};

/** Deputies exist only on teams. Ops team Deputies by the service line Head or Super Admin. */
export const canAppointDeputy = (actor: Actor, tree: OrgTree, unitId: string): boolean => {
  if (!isWriter(actor)) return false;
  const unit = tree.get(unitId);
  // U-05: undecided, denied until decided (Deputies of departments and service lines).
  if (!unit || unit.type !== 'TEAM' || !unit.parentId) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  // U-04: undecided, denied until decided (Sales Lead appointing a sales team Deputy).
  if (departmentKindOf(tree, unitId) !== 'OPERATION') return false;
  if (tree.get(unit.parentId)?.type !== 'SERVICE_LINE') return false;
  // U-03: undecided, denied until decided (Team Leader appointing own Co-leader).
  return actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === unit.parentId);
};

export type AddMemberInput = {
  unitId: string;
  /** Null when inviting someone new. */
  target: Person | null;
  position: Position;
  /** The designation is set and is an active entry of the list. */
  designationValid: boolean;
};

export const canAddMember = (actor: Actor, tree: OrgTree, input: AddMemberInput): boolean => {
  const unit = tree.get(input.unitId);
  if (!unit || !unit.isActive || !input.designationValid) return false;
  if (input.target) {
    if (!isLive(input.target)) return false;
    // U-06: undecided, denied until decided (one person in several units).
    if (input.target.memberships.length > 0) return false;
  }
  if (input.position === 'HEAD') return canAppointHead(actor, tree, input.unitId);
  if (input.position === 'DEPUTY') return canAppointDeputy(actor, tree, input.unitId);
  return manages(actor, tree, input.unitId);
};

const holds = (target: Person, m: MembershipRef): boolean =>
  target.memberships.some((x) => x.unitId === m.unitId && x.position === m.position);

/** Super Admin targets are never acted on: higher for everyone else; U-09 for other Super Admins. */
const isProtectedTarget = (actor: Actor, target: Person): boolean =>
  target.id === actor.id || target.systemRole === 'SUPER_ADMIN';

export const canRemoveMember = (
  actor: Actor,
  tree: OrgTree,
  target: Person,
  membership: MembershipRef,
): boolean => {
  if (!isWriter(actor) || !holds(target, membership)) return false;
  // U-09: undecided, denied until decided (Super Admin acting on another Super Admin).
  if (isProtectedTarget(actor, target)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  // U-07: undecided, denied until decided (anyone else but the Sales Lead removing members).
  return actor.memberships.some((own) => {
    const u = unitOf(tree, own);
    return (
      own.position === 'HEAD' &&
      u?.type === 'DEPARTMENT' &&
      u.departmentKind === 'SALES' &&
      outranks(tree, own, membership)
    );
  });
};

/** U-08: undecided, denied until decided (who may move a member between teams). */
export const canMoveMember = (): boolean => false;

export const canChangePosition = (
  actor: Actor,
  tree: OrgTree,
  target: Person,
  membership: MembershipRef,
  newPosition: Position,
): boolean => {
  if (!isWriter(actor) || !holds(target, membership)) return false;
  if (isProtectedTarget(actor, target)) return false;
  if (newPosition === membership.position) return false;
  const needs = (p: Position): boolean =>
    p === 'HEAD'
      ? canAppointHead(actor, tree, membership.unitId)
      : p === 'DEPUTY'
        ? canAppointDeputy(actor, tree, membership.unitId)
        : true;
  return needs(membership.position) && needs(newPosition);
};

// ───────────────────────── Block, delete, grants ─────────────────────────

/**
 * Position rule 4: a department or service line Head whose scope strictly covers every
 * membership of the target, or Super Admin. Never Team Leaders or Deputies.
 */
const coversFully = (actor: Actor, tree: OrgTree, target: Person): boolean => {
  if (!isWriter(actor)) return false;
  // U-12 (self) and U-09 (another Super Admin): undecided, denied until decided.
  if (isProtectedTarget(actor, target)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  // U-05: undecided, denied until decided (Deputies of departments and service lines).
  const heads = headMemberships(actor, tree, ['DEPARTMENT', 'SERVICE_LINE']);
  if (heads.length === 0) return false;
  // U-10: undecided, denied until decided (target with no memberships).
  if (target.memberships.length === 0) return false;
  // U-13: undecided, denied until decided (equal or higher target) — outranks is strict.
  return target.memberships.every((tm) => heads.some((own) => outranks(tree, own, tm)));
};

export const canBlock = (actor: Actor, tree: OrgTree, target: Person): boolean =>
  coversFully(actor, tree, target);
export const canUnblock = canBlock;
export const canDeleteUser = canBlock;

export const canRestoreUser = (actor: Actor, deletedAt: Date, now: Date = new Date()): boolean =>
  // U-11: undecided, denied until decided (Heads restoring accounts).
  isSuperAdmin(actor) && now.getTime() - deletedAt.getTime() <= RESTORE_WINDOW_MS;

export const canGrantTool = (actor: Actor, tree: OrgTree, target: Person): boolean =>
  coversFully(actor, tree, target);

export const canRevokeTool = (actor: Actor): boolean =>
  // U-14: undecided, denied until decided (Heads revoking grants).
  isSuperAdmin(actor);

/** Holding a tool permission. No grant means not allowed. */
export const hasTool = (actor: Actor, permission: ToolPermission): boolean =>
  // U-17: undecided, denied until decided (Super Admin without a grant).
  // U-18: undecided, denied until decided (Viewer holding a grant).
  isWriter(actor) && actor.toolPermissions.includes(permission);

export const canReadAnnouncements = (actor: Actor): boolean => isLive(actor);
export const canPostAnnouncement = (actor: Actor): boolean =>
  hasTool(actor, 'ANNOUNCEMENT_CREATE');

// ───────────────────────── Designations, sheet, sync ─────────────────────────

export const canEditDesignations = (actor: Actor): boolean => isSuperAdmin(actor);

export const canRegisterSheetTab = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) && (actor.systemRole === 'SUPER_ADMIN' || isHeadOfDepartment(actor, tree, 'SALES'));

/** Map a sheet "Delivered By" text to a team. */
export const canMapTeamAlias = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  if (!isWriter(actor)) return false;
  const team = tree.get(teamId);
  if (!team || team.type !== 'TEAM') return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return actor.memberships.some((m) => {
    const u = unitOf(tree, m);
    if (m.position !== 'HEAD' || !u) return false;
    const eligible =
      u.type === 'SERVICE_LINE' || (u.type === 'DEPARTMENT' && u.departmentKind === 'OPERATION');
    return eligible && isAtOrBelow(tree, teamId, u.id);
  });
};

export const canSyncNow = (actor: Actor, tree: OrgTree): boolean => {
  if (!isWriter(actor)) return false;
  // U-20: undecided, denied until decided (Super Admin).
  if (actor.systemRole === 'SUPER_ADMIN') return false;
  // U-19: undecided, denied until decided (team Heads and Co-leaders).
  return headMemberships(actor, tree, ['DEPARTMENT', 'SERVICE_LINE']).length > 0;
};

// ───────────────────────── Projects ─────────────────────────

export const canAssign = (
  actor: Actor,
  tree: OrgTree,
  project: ProjectRef,
  assignee?: Person,
): boolean => {
  if (!project.teamId || departmentKindOf(tree, project.teamId) !== 'OPERATION') return false;
  if (!manages(actor, tree, project.teamId)) return false;
  if (assignee) {
    const teamId = project.teamId;
    return isLive(assignee) && assignee.memberships.some((m) => m.unitId === teamId);
  }
  return true;
};

export const canSeeProject = (actor: Actor, tree: OrgTree, project: ProjectRef): boolean => {
  if (!isLive(actor)) return false;
  if (actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER') return true;
  if (actor.memberships.some((m) => m.position === 'HEAD')) return true;
  if (actor.memberships.some((m) => departmentKindOf(tree, m.unitId) === 'SALES')) return true;
  const teamId = project.teamId;
  if (!teamId) return false;
  // U-21: undecided, denied until decided (Co-leader seeing other teams' projects).
  return actor.memberships.some((m) => m.unitId === teamId) || manages(actor, tree, teamId);
};

export const canAskAi = canSeeProject;

// ───────────────────────── Issues ─────────────────────────

/** Rule `canRaiseIssue`: any ACTIVE user except Viewer, on a project they can see. */
export const canRaiseIssue = (actor: Actor, tree: OrgTree, project: ProjectRef | null): boolean =>
  isWriter(actor) && (project ? canSeeProject(actor, tree, project) : true);

/** What a route checks: the rule plus the tool grant. */
export const canCreateIssue = (actor: Actor, tree: OrgTree, project: ProjectRef | null): boolean =>
  // U-15: undecided, denied until decided (raising without ISSUE_CREATE).
  canRaiseIssue(actor, tree, project) && hasTool(actor, 'ISSUE_CREATE');

/** Rule `canResolveIssue`. */
export const canResolveIssue = (actor: Actor, tree: OrgTree, issue: IssueRef): boolean => {
  if (!isWriter(actor)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (isHeadOfDepartment(actor, tree, 'SALES')) return true;
  // U-23: undecided, denied until decided (issue with no team: nobody else qualifies).
  if (manages(actor, tree, issue.teamId)) return true;
  const p = issue.project;
  // U-22: undecided, denied until decided (sales Team Lead on their members' projects).
  return !!p && (p.salesPersonId === actor.id || p.assigneeIds.includes(actor.id));
};

/** What a route checks: a note, the rule and the tool grant. */
export const canChangeIssueStatus = (
  actor: Actor,
  tree: OrgTree,
  issue: IssueRef,
  note: string | null | undefined,
): boolean =>
  !!note &&
  note.trim().length > 0 &&
  canResolveIssue(actor, tree, issue) &&
  // U-16: undecided, denied until decided (changing status without ISSUE_UPDATE).
  hasTool(actor, 'ISSUE_UPDATE');

// ───────────────────────── Chat ─────────────────────────

export const chatRoleOf = (actor: Actor, c: ConversationRef): ChatRole | null =>
  c.members.find((m) => m.userId === actor.id)?.role ?? null;

const isChatManager = (actor: Actor, c: ConversationRef): boolean => {
  const role = chatRoleOf(actor, c);
  return role === 'OWNER' || role === 'ADMIN';
};

export const canCreateConversation = (actor: Actor): boolean =>
  // U-24: undecided, denied until decided (Viewer creating groups).
  isWriter(actor);

/** The actor is a current member; nobody else, Super Admin included. */
export const canReadConversation = (actor: Actor, c: ConversationRef): boolean =>
  isLive(actor) && chatRoleOf(actor, c) !== null;

export const canSendMessage = (actor: Actor, c: ConversationRef): boolean =>
  isWriter(actor) && chatRoleOf(actor, c) !== null;

export const canAddConversationMember = (
  actor: Actor,
  c: ConversationRef,
  target: Person,
): boolean =>
  isWriter(actor) &&
  // U-29: undecided, denied until decided (manual changes to project groups).
  c.type === 'GROUP' &&
  isChatManager(actor, c) &&
  isLive(target) &&
  !c.members.some((m) => m.userId === target.id);

export const canRemoveConversationMember = (
  actor: Actor,
  c: ConversationRef,
  targetUserId: string,
): boolean => {
  if (!isWriter(actor) || c.type !== 'GROUP' || !isChatManager(actor, c)) return false;
  if (targetUserId === actor.id) return false;
  // U-26 (removing the Owner) and U-27 (removing an Admin): undecided, denied until decided.
  return c.members.find((m) => m.userId === targetUserId)?.role === 'MEMBER';
};

export const canRenameConversation = (actor: Actor, c: ConversationRef): boolean =>
  isWriter(actor) && c.type === 'GROUP' && isChatManager(actor, c);

export const canPromoteToAdmin = (
  actor: Actor,
  c: ConversationRef,
  targetUserId: string,
): boolean =>
  isWriter(actor) &&
  c.type === 'GROUP' &&
  isChatManager(actor, c) &&
  c.members.find((m) => m.userId === targetUserId)?.role === 'MEMBER';

/** U-27 and U-28: undecided, denied until decided (demoting an Admin). */
export const canDemoteAdmin = (): boolean => false;

export const canLeaveConversation = (actor: Actor, c: ConversationRef): boolean => {
  const role = chatRoleOf(actor, c);
  // U-25: undecided, denied until decided (Owner leaving).
  return isWriter(actor) && c.type === 'GROUP' && (role === 'MEMBER' || role === 'ADMIN');
};

export const canEditMessage = (actor: Actor, c: ConversationRef, msg: MessageRef): boolean =>
  isWriter(actor) && chatRoleOf(actor, c) !== null && msg.senderId === actor.id;

export const canDeleteMessage = (actor: Actor, c: ConversationRef, msg: MessageRef): boolean =>
  // U-30: undecided, denied until decided (Owner or Admin deleting others' messages).
  canEditMessage(actor, c, msg);

// ───────────────────────── Audit log and carried-over modules ─────────────────────────

export const canReadAuditLog = (actor: Actor): boolean =>
  // U-31 (Viewer): undecided, T-015 allows Viewer to read until decided.
  // U-32 (department and service line Heads), U-33 (team Heads): undecided, denied until decided.
  isSuperAdmin(actor) || (isLive(actor) && actor.systemRole === 'VIEWER');

export const canReadComplaints = (actor: Actor): boolean =>
  // U-34: undecided, denied until decided (Super Admin or Viewer not a complaint manager).
  isLive(actor) && actor.isComplaintManager;

export const canChangeComplaintStatus = (actor: Actor): boolean =>
  isWriter(actor) && actor.isComplaintManager;

export const canAppointComplaintManager = (actor: Actor): boolean => isSuperAdmin(actor);
export const canRunDatabaseTool = (actor: Actor): boolean => isSuperAdmin(actor);
export const canChangeAiLimit = (actor: Actor): boolean => isSuperAdmin(actor);
