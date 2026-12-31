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

const RANK: Record<Position, number> = { HEAD: 0, MANAGER: 0, DEPUTY: 1, MEMBER: 2 };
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

/** HEAD of a unit, or (ADR 0036) MANAGER of a Sales or BDT department: the position that runs everything below. */
const runsUnit = (p: Position): boolean => p === 'HEAD' || p === 'MANAGER';

const headMemberships = (actor: Actor, tree: OrgTree, types: UnitType[]): MembershipRef[] =>
  actor.memberships.filter((m) => {
    const u = unitOf(tree, m);
    return runsUnit(m.position) && !!u && types.includes(u.type);
  });

/** Head (legacy) or Manager (ADR 0036) of the department of this kind. */
const isHeadOfDepartment = (actor: Actor, tree: OrgTree, kind: DepartmentKind): boolean =>
  actor.memberships.some((m) => {
    const u = unitOf(tree, m);
    return runsUnit(m.position) && u?.type === 'DEPARTMENT' && u.departmentKind === kind;
  });

/** ADR 0036: a Manager of a Sales or BDT department that holds the unit. */
const isDepartmentManagerAbove = (actor: Actor, tree: OrgTree, unitId: string): boolean =>
  actor.memberships.some((m) => {
    const u = unitOf(tree, m);
    return m.position === 'MANAGER' && u?.type === 'DEPARTMENT' && m.unitId !== unitId && isAtOrBelow(tree, unitId, u.id);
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

// ───────────────────────── Team page scope ─────────────────────────

export type TeamScope = { all: boolean; unitIds: Set<string> };

/**
 * Which units the Team page shows (client decision 2026-11-28). Super Admin and Viewer see all.
 * A Head (or legacy Deputy) of a department or sub-department sees it and every active unit below it;
 * a Team Leader sees only their own team; a plain member sees nothing. Only active units count.
 */
export const teamScope = (actor: Actor, tree: OrgTree): TeamScope => {
  const unitIds = new Set<string>();
  if (!isLive(actor)) return { all: false, unitIds };
  if (actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER') return { all: true, unitIds };
  const leads = actor.memberships.filter((m) => m.position !== 'MEMBER' && tree.get(m.unitId)?.isActive);
  for (const m of leads) {
    const unit = tree.get(m.unitId)!;
    if (unit.type === 'TEAM') {
      unitIds.add(unit.id);
      continue;
    }
    for (const n of tree.values()) {
      // A unit counts only when it and every unit between it and the led unit are active.
      if (!n.isActive) continue;
      const chain = ancestorsOf(tree, n.id);
      const idx = chain.findIndex((u) => u.id === unit.id);
      if (idx >= 0 && chain.slice(0, idx + 1).every((u) => u.isActive)) unitIds.add(n.id);
    }
  }
  return { all: false, unitIds };
};

export const canSeeTeamPage = (actor: Actor, tree: OrgTree): boolean => {
  const s = teamScope(actor, tree);
  return s.all || s.unitIds.size > 0;
};

// ───────────────────────── Departments, service lines, teams ─────────────────────────

export const canCreateDepartmentOrServiceLine = (actor: Actor): boolean => isSuperAdmin(actor);

/** Rename or deactivate a department or service line. */
export const canEditDepartmentOrServiceLine = (actor: Actor): boolean =>
  // U-01: undecided, denied until decided (Ops Head renaming a service line).
  isSuperAdmin(actor);

// ───────────────────────── Structure (ADR 0036) ─────────────────────────

/** Why a unit may not go under this parent, or null when the shape is allowed. */
export const unitParentProblem = (tree: OrgTree, type: UnitType, parentId: string | null): string | null => {
  if (type === 'DEPARTMENT') return parentId ? 'A department has no parent' : null;
  const parent = parentId ? tree.get(parentId) : undefined;
  if (!parent || !parent.isActive) return 'The parent unit does not exist or is closed';
  const kind = departmentKindOf(tree, parent.id);
  // ADR 0081: a sub-department sits under Operation or Sales (optional for Sales), never under BDT.
  if (type === 'SERVICE_LINE') {
    return parent.type === 'DEPARTMENT' && (kind === 'OPERATION' || kind === 'SALES') ? null : 'A sub-department can only sit under Operation or Sales';
  }
  if (parent.type === 'SERVICE_LINE') {
    return kind === 'OPERATION' || kind === 'SALES' ? null : 'A team can only sit under an Operation or Sales sub-department';
  }
  if (parent.type === 'DEPARTMENT') {
    return kind === 'SALES' || kind === 'BDT' ? null : 'An Operation team must sit under a sub-department';
  }
  return 'A team can only sit under a sub-department or the Sales or BDT department';
};

/** Why a position may not be held in this unit, or null. MANAGER only on Sales or BDT; no Head or Deputy on a department. */
export const positionProblem = (tree: OrgTree, unitId: string, position: Position): string | null => {
  const unit = tree.get(unitId);
  if (!unit) return 'Unit not found';
  if (position === 'MANAGER') {
    // ADR 0112: Sales has Managers again (ADR 0075 had removed them); BDT keeps its Managers (ADR 0036).
    return unit.type === 'DEPARTMENT' && (unit.departmentKind === 'SALES' || unit.departmentKind === 'BDT')
      ? null
      : 'A Manager can only be set on the Sales or BDT department';
  }
  if (unit.type === 'DEPARTMENT' && position !== 'MEMBER') return 'A department has Managers, not a Head or Deputy';
  return null;
};

/**
 * ADR 0036: who runs the teams under this parent. Super Admin anywhere; the Manager (HEAD) of an Operation
 * sub-department for its teams; a Manager of the Sales or BDT department for the teams in it.
 */
const runsTeamsUnder = (actor: Actor, tree: OrgTree, parentId: string): boolean => {
  if (!isWriter(actor)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  const parent = tree.get(parentId);
  if (!parent) return false;
  if (parent.type === 'SERVICE_LINE' && actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === parentId)) {
    return true;
  }
  return actor.memberships.some((m) => {
    const u = unitOf(tree, m);
    return m.position === 'MANAGER' && u?.type === 'DEPARTMENT' && isAtOrBelow(tree, parentId, u.id);
  });
};

/** Create a team (ADR 0036): only where the structure allows one, by the people who run the parent. */
export const canCreateTeam = (actor: Actor, tree: OrgTree, parentId: string): boolean =>
  unitParentProblem(tree, 'TEAM', parentId) === null && runsTeamsUnder(actor, tree, parentId);

/** Change a team's Lead (ADR 0036): the same people who may create a team under its parent. */
export const canChangeLead = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  const team = tree.get(teamId);
  if (!team || team.type !== 'TEAM' || !team.isActive || !team.parentId) return false;
  return runsTeamsUnder(actor, tree, team.parentId);
};

/** Rename or close a team: only someone who manages the unit above it. */
export const canEditTeam = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  const team = tree.get(teamId);
  if (!team || team.type !== 'TEAM' || !team.parentId) return false;
  return manages(actor, tree, team.parentId);
};

// ───────────────────────── Position rules ─────────────────────────

/** Position rules 2 and 5 (ADR 0018): Head of the parent unit, or Super Admin. A Manager appoints the Leaders of their teams. */
export const canAppointHead = (actor: Actor, tree: OrgTree, unitId: string): boolean => {
  if (!isWriter(actor)) return false;
  const unit = tree.get(unitId);
  if (!unit) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (!unit.parentId) return false;
  // ADR 0036: a Sales or BDT department Manager chooses the Lead of every team in the department.
  if (unit.type === 'TEAM' && isDepartmentManagerAbove(actor, tree, unitId)) return true;
  // U-02: undecided, denied until decided (Ops Head appointing a Team Leader two levels down).
  return actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === unit.parentId);
};

/**
 * A team has one Leader and its members, no Co-leader (ADR 0017). Nobody can appoint a Deputy any more.
 * `canReleaseDeputy` keeps the old appointment rule so a Deputy who already exists can still be demoted or removed.
 */
export const canAppointDeputy = (_actor: Actor, _tree: OrgTree, _unitId: string): boolean => false;

/** Who may change or remove an existing Deputy: the old appointment rule. */
const canReleaseDeputy = (actor: Actor, tree: OrgTree, unitId: string): boolean => {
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

/** ADR 0102 §9: only the Super Admin brings in a new person: an invite, a sign-in, or a first place in a team. */
export const canAddPeople = (actor: Actor): boolean => isSuperAdmin(actor);

export const ADD_PEOPLE_ONLY = 'Only the Super Admin can add new people. Ask the Super Admin.';
export const ADD_TO_OWN_TEAMS = 'You can add people only to the teams you lead or manage.';

/**
 * ADR 0112: who may bring a new person into this unit. The Super Admin anywhere; whoever runs the teams under a team's
 * parent (an Operation Manager for the teams of their service line, a Sales or BDT Manager for the teams of their
 * department); a team's Leader for their own team, as a plain member only (`canAddMember` checks the position).
 */
export const canAddPeopleTo = (actor: Actor, tree: OrgTree, unitId: string): boolean => {
  if (isSuperAdmin(actor)) return true;
  if (!isWriter(actor)) return false;
  const unit = tree.get(unitId);
  if (!unit || !unit.isActive || unit.type !== 'TEAM' || !unit.parentId) return false;
  return leadsTeam(actor, tree, unitId) || runsTeamsUnder(actor, tree, unit.parentId);
};

/** ADR 0112: may add people somewhere, so the People page and its Add member button show. */
export const canAddPeopleSomewhere = (actor: Actor, tree: OrgTree): boolean =>
  isSuperAdmin(actor) || (isWriter(actor) && [...tree.values()].some((u) => u.type === 'TEAM' && canAddPeopleTo(actor, tree, u.id)));

/** An Operation service line, the unit an Operation Manager runs. */
export const isOpsLine = (tree: OrgTree, unitId: string): boolean => tree.get(unitId)?.type === 'SERVICE_LINE' && departmentKindOf(tree, unitId) === 'OPERATION';

/** ADR 0106: one Operation Manager may manage several service lines, one for each category of the KAM sheet. Everyone else is in one unit. */
/** An Operation team: a team under an Operation service line. */
const isOpsTeam = (tree: OrgTree, unitId: string): boolean => {
  const unit = tree.get(unitId);
  return unit?.type === 'TEAM' && !!unit.parentId && isOpsLine(tree, unit.parentId);
};

/** A Manager's leading post on an Operation service line (Head or Deputy). */
const leadsOpsLine = (tree: OrgTree, m: MembershipRef): boolean => (m.position === 'HEAD' || m.position === 'DEPUTY') && isOpsLine(tree, m.unitId);

/**
 * ADR 0106: one Operation Manager may manage several service lines, one for each category of the KAM sheet. An Operation
 * Manager may also be the Lead (HEAD) of Operation teams, and an Operation team Lead may be made a Manager (Head of an
 * Operation line) and keep the team post. Everyone else is in one unit.
 */
export const managesAnotherLine = (tree: OrgTree, target: Pick<Person, 'memberships'>, unitId: string, position: Position): boolean => {
  if (position !== 'HEAD' || target.memberships.length === 0) return false;
  if (target.memberships.some((m) => m.unitId === unitId)) return false;
  // ADR 0146: a Manager adds another line, and an Operation team Lead may be made a Manager and keep the team post.
  if (isOpsLine(tree, unitId)) {
    return target.memberships.every((m) => leadsOpsLine(tree, m) || (m.position === 'HEAD' && isOpsTeam(tree, m.unitId)));
  }
  if (isOpsTeam(tree, unitId)) {
    return target.memberships.every((m) => leadsOpsLine(tree, m) || (m.position === 'HEAD' && isOpsTeam(tree, m.unitId))) &&
      target.memberships.some((m) => leadsOpsLine(tree, m));
  }
  return false;
};

/** ADR 0146: the person holds a Head or Deputy post on an Operation service line (an Operations Manager). */
export const holdsOpsLinePost = (tree: OrgTree, memberships: MembershipRef[]): boolean => memberships.some((m) => leadsOpsLine(tree, m));

/** ADR 0146: the person is Head of this Operation team. */
export const isOpsTeamHead = (tree: OrgTree, m: MembershipRef): boolean => m.position === 'HEAD' && isOpsTeam(tree, m.unitId);

/**
 * ADR 0146 "Take the lead": the Head of an Operation service line makes themself the Lead of an open team of that line.
 * Not the Super Admin (no unit), not a Deputy of the line, not a Sales or BDT Manager, not someone already its Lead.
 */
export const canTakeLead = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  if (!isWriter(actor) || actor.systemRole === 'SUPER_ADMIN') return false;
  const team = tree.get(teamId);
  if (!team || !team.isActive || !team.parentId || !isOpsTeam(tree, teamId)) return false;
  if (!actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === team.parentId)) return false;
  if (actor.memberships.some((m) => m.unitId === teamId && m.position === 'HEAD')) return false;
  return managesAnotherLine(tree, actor, teamId, 'HEAD');
};

/** Shown when the last Operation line post of a Manager who still leads Operation teams would go. */
export const REMOVE_TEAM_LEAD_FIRST = 'Remove their team Lead posts first.';

/**
 * ADR 0146: removing (`newPosition` null) or demoting the person's Operation line post (Head or Deputy) would leave
 * their Operation team Head posts without the line post that allows them. Refused while no other line post stays.
 */
export const leavesTeamLeadOrphaned = (tree: OrgTree, target: Pick<Person, 'memberships'>, membership: MembershipRef, newPosition: Position | null): boolean => {
  if (!leadsOpsLine(tree, membership)) return false;
  if (newPosition === 'HEAD' || newPosition === 'DEPUTY') return false;
  const others = target.memberships.filter((m) => m.unitId !== membership.unitId);
  return others.some((m) => m.position === 'HEAD' && isOpsTeam(tree, m.unitId)) && !others.some((m) => leadsOpsLine(tree, m));
};

/** The person without their Operation team Head posts: to tell "remove them first" from a plain refusal. */
export const withoutTeamLeadPosts = <T extends Pick<Person, 'memberships'>>(tree: OrgTree, target: T): T => ({
  ...target,
  memberships: target.memberships.filter((m) => !(m.position === 'HEAD' && isOpsTeam(tree, m.unitId))),
});

export const canAddMember = (actor: Actor, tree: OrgTree, input: AddMemberInput): boolean => {
  if (!canAddPeopleTo(actor, tree, input.unitId)) return false;
  const unit = tree.get(input.unitId);
  if (!unit || !unit.isActive || !input.designationValid) return false;
  if (positionProblem(tree, input.unitId, input.position)) return false;
  if (input.target) {
    if (!isLive(input.target)) return false;
    // U-06: undecided, denied until decided (one person in several units).
    if (input.target.memberships.length > 0 && !managesAnotherLine(tree, input.target, input.unitId, input.position)) return false;
  }
  if (input.position === 'HEAD' || input.position === 'MANAGER') return canAppointHead(actor, tree, input.unitId);
  if (input.position === 'DEPUTY') return canAppointDeputy(actor, tree, input.unitId);
  return true;
};

const holds = (target: Person, m: MembershipRef): boolean =>
  target.memberships.some((x) => x.unitId === m.unitId && x.position === m.position);

/** Super Admin targets are never acted on: higher for everyone else; U-09 for other Super Admins. */
const isProtectedTarget = (actor: Actor, target: Person): boolean =>
  target.id === actor.id || target.systemRole === 'SUPER_ADMIN';

/** ADR 0077: the actor is the Lead (HEAD) of this team. */
export const leadsTeam = (actor: Actor, tree: OrgTree, unitId: string): boolean =>
  isWriter(actor) && tree.get(unitId)?.type === 'TEAM' && actor.memberships.some((m) => m.position === 'HEAD' && m.unitId === unitId);

export const canRemoveMember = (
  actor: Actor,
  tree: OrgTree,
  target: Person,
  membership: MembershipRef,
): boolean => {
  if (!isWriter(actor) || !holds(target, membership)) return false;
  // U-09: undecided, denied until decided (Super Admin acting on another Super Admin).
  if (isProtectedTarget(actor, target)) return false;
  if (leavesTeamLeadOrphaned(tree, target, membership, null)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  // ADR 0077: a team's Lead removes a plain member of their own team.
  if (membership.position === 'MEMBER' && leadsTeam(actor, tree, membership.unitId)) return true;
  // ADR 0018: a department Head or a sub-department Manager removes people below them in their own scope.
  return actor.memberships.some((own) => {
    const u = unitOf(tree, own);
    return runsUnit(own.position) && (u?.type === 'DEPARTMENT' || u?.type === 'SERVICE_LINE') && outranks(tree, own, membership);
  });
};

/**
 * ADR 0018: Super Admin, or a department Head or sub-department Manager whose scope holds both teams, moves a plain
 * member between two open teams. A Leader is made a Member first.
 */
/** Whether the actor is Super Admin or a Head of a department or sub-department above the unit: they may remove and move its people. */
export const headsAbove = (actor: Actor, tree: OrgTree, unitId: string): boolean => {
  if (!isWriter(actor)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return actor.memberships.some((own) => {
    const u = unitOf(tree, own);
    return runsUnit(own.position) && (u?.type === 'DEPARTMENT' || u?.type === 'SERVICE_LINE') && own.unitId !== unitId && isAtOrBelow(tree, unitId, own.unitId);
  });
};

export const canMoveMember = (
  actor: Actor,
  tree: OrgTree,
  target: Person,
  membership: MembershipRef,
  toUnitId: string,
): boolean => {
  if (!isWriter(actor) || !holds(target, membership) || isProtectedTarget(actor, target)) return false;
  const from = tree.get(membership.unitId);
  const to = tree.get(toUnitId);
  if (!from || !to || from.type !== 'TEAM' || to.type !== 'TEAM' || !from.isActive || !to.isActive) return false;
  if (membership.position !== 'MEMBER' || membership.unitId === toUnitId) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return actor.memberships.some((own) => {
    const u = unitOf(tree, own);
    return (
      runsUnit(own.position) &&
      (u?.type === 'DEPARTMENT' || u?.type === 'SERVICE_LINE') &&
      isAtOrBelow(tree, membership.unitId, own.unitId) &&
      isAtOrBelow(tree, toUnitId, own.unitId)
    );
  });
};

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
  if (positionProblem(tree, membership.unitId, newPosition)) return false;
  if (leavesTeamLeadOrphaned(tree, target, membership, newPosition)) return false;
  // A Manager who also leads a team stays its Lead or leaves it: a team post beside other posts is only ever HEAD.
  const others = target.memberships.filter((x) => x.unitId !== membership.unitId);
  if (tree.get(membership.unitId)?.type === 'TEAM' && others.length > 0 && !managesAnotherLine(tree, { memberships: others }, membership.unitId, newPosition)) {
    return false;
  }
  const needs = (p: Position): boolean =>
    p === 'HEAD' || p === 'MANAGER'
      ? canAppointHead(actor, tree, membership.unitId)
      : p === 'DEPUTY'
        ? p === membership.position && canReleaseDeputy(actor, tree, membership.unitId)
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

/** ADR 0036: units the actor runs as a Manager: any Head, Deputy or Manager post on a department or service line. */
const managedUnitIds = (actor: Actor, tree: OrgTree): string[] =>
  actor.memberships
    .filter((m) => {
      const u = unitOf(tree, m);
      return m.position !== 'MEMBER' && (u?.type === 'DEPARTMENT' || u?.type === 'SERVICE_LINE');
    })
    .map((m) => m.unitId);

/**
 * ADR 0036 member rule (block, unblock, purge, reset password). Super Admin acts on anyone but
 * themselves. A team Lead acts on plain members of their own team. A Manager acts on the members and
 * Leads of every team below them. Only Super Admin acts on a Manager or a Super Admin, or on someone
 * outside every team.
 */
const actsOnMember = (actor: Actor, tree: OrgTree, target: Person): boolean => {
  if (!isWriter(actor) || target.id === actor.id) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (target.systemRole === 'SUPER_ADMIN' || target.memberships.length === 0) return false;
  const managed = managedUnitIds(actor, tree);
  const ledTeams = actor.memberships
    .filter((m) => m.position === 'HEAD' && unitOf(tree, m)?.type === 'TEAM')
    .map((m) => m.unitId);
  return target.memberships.every((tm) => {
    // A post on a department or service line makes the target a Manager.
    if (tree.get(tm.unitId)?.type !== 'TEAM' || tm.position === 'MANAGER') return false;
    if (managed.some((id) => id !== tm.unitId && isAtOrBelow(tree, tm.unitId, id))) return true;
    return tm.position === 'MEMBER' && ledTeams.includes(tm.unitId);
  });
};

export const canBlock = (actor: Actor, tree: OrgTree, target: Person): boolean => actsOnMember(actor, tree, target);
export const canUnblock = canBlock;
/** ADR 0036: permanent delete, for the same people as block. */
export const canPurgeUser = canBlock;
/** ADR 0036: a new temporary password, for the people who may add and block the member. */
export const canResetPassword = canBlock;
/** ADR 0112: the restorable soft delete, for the same people as block (ADR 0036 had it Super Admin only). Never on themselves. */
export const canDeleteUser = (actor: Actor, tree: OrgTree, target: Person): boolean =>
  target.id !== actor.id && (isSuperAdmin(actor) || actsOnMember(actor, tree, target));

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

/** ADR 0060 §5: the shift list is edited by the Super Admin and the Managers of the Sales department. */
export const canEditShifts = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) && (isSuperAdmin(actor) || isSalesDepartmentManager(actor, tree));

// ───────────────────────── Update Sheet ─────────────────────────

/** Where an Update Sheet entry belongs: who wrote it and which team and service line. */
export type UpdateEntryRef = { createdById: string; teamId: string | null; serviceLineId: string | null };

/** In a Sales department. */
export const isSalesMember = (actor: Actor, tree: OrgTree): boolean =>
  actor.memberships.some((m) => departmentKindOf(tree, m.unitId) === 'SALES');

/**
 * By default Sales members, any Head or Deputy (leaders and Operation managers) and the Super Admin
 * can write on the sheet. Anyone else needs the grant. Decided by the client; settles U-17 for this tool.
 */
export const canCreateUpdateEntry = (actor: Actor, tree: OrgTree): boolean =>
  hasTool(actor, 'UPDATE_SHEET_CREATE') ||
  (isWriter(actor) &&
    (isSuperAdmin(actor) || isSalesMember(actor, tree) || actor.memberships.some((m) => m.position !== 'MEMBER')));

/** Today's rule: the writer, a Super Admin, a head of the entry's line, or a TL-check holder. */
export const canEditUpdateEntry = (actor: Actor, tree: OrgTree, entry: UpdateEntryRef): boolean =>
  canCreateUpdateEntry(actor, tree) &&
  (actor.id === entry.createdById ||
    isSuperAdmin(actor) ||
    manages(actor, tree, entry.serviceLineId ?? entry.teamId) ||
    hasTool(actor, 'UPDATE_SHEET_TL_CHECK'));

/**
 * TL check needs the grant and a leading role over the entry's service line: a head or deputy of
 * that line or of a team below it, a head above it, or a Super Admin.
 */
export const canTlCheck = (actor: Actor, tree: OrgTree, entry: UpdateEntryRef): boolean => {
  if (!hasTool(actor, 'UPDATE_SHEET_TL_CHECK')) return false;
  if (isSuperAdmin(actor)) return true;
  const unitId = entry.serviceLineId ?? entry.teamId;
  if (!unitId) return false;
  return (
    manages(actor, tree, unitId) ||
    actor.memberships.some((m) => m.position !== 'MEMBER' && isAtOrBelow(tree, m.unitId, unitId))
  );
};

export const canMarkSent = (actor: Actor): boolean => hasTool(actor, 'UPDATE_SHEET_DONE');

/** Sales people and the Super Admin add the sales note (Concern). */
export const canAddSalesNote = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) && (isSuperAdmin(actor) || isSalesMember(actor, tree));

// ───────────────────────── Two-way updates (ADR 0026) ─────────────────────────

export type UpdateSideName = 'SALES' | 'OPERATION';

/** The side a person acts for. Someone in both departments, or in neither (Super Admin), has no fixed side. */
export const sideOf = (actor: Actor, tree: OrgTree): UpdateSideName | null => {
  const sales = isSalesMember(actor, tree);
  const ops = isOperationMember(actor, tree);
  if (sales && !ops) return 'SALES';
  if (ops && !sales) return 'OPERATION';
  return null;
};

export type UpdateScope = { all: boolean; salesTeamIds: string[]; opsTeamIds: string[]; opsLineIds: string[] };

/**
 * Who sees an update (ADR 0026): the sales team that owns the profile (ADR 0025), and the Operation team the
 * update is for with its Leader, Manager and Head (ADR 0024). Super Admin, Viewer and the Sales Head see all.
 * Operation members of a team see that team's updates; a Head or Deputy of an Operation line or department sees
 * every team and line below. Lines count only for updates with no team.
 */
export const updateScope = (actor: Actor, tree: OrgTree): UpdateScope => {
  const sales = salesTeamScope(actor, tree);
  if (sales.all) return { all: true, salesTeamIds: [], opsTeamIds: [], opsLineIds: [] };
  const teams = new Set<string>();
  const lines = new Set<string>();
  if (isLive(actor)) {
    for (const m of actor.memberships) {
      const u = tree.get(m.unitId);
      if (!u || departmentKindOf(tree, u.id) !== 'OPERATION') continue;
      if (u.type === 'TEAM') teams.add(u.id);
      if (u.type === 'SERVICE_LINE') lines.add(u.id);
      if (m.position === 'MEMBER' || u.type === 'TEAM') continue;
      for (const n of tree.values()) {
        if (n.id === u.id || !isAtOrBelow(tree, n.id, u.id)) continue;
        if (n.type === 'TEAM') teams.add(n.id);
        if (n.type === 'SERVICE_LINE') lines.add(n.id);
      }
    }
  }
  return { all: false, salesTeamIds: sales.teamIds, opsTeamIds: [...teams], opsLineIds: [...lines] };
};

// ───────────────────────── Operation side ─────────────────────────

/** In an Operation department. */
export const isOperationMember = (actor: Actor, tree: OrgTree): boolean =>
  actor.memberships.some((m) => departmentKindOf(tree, m.unitId) === 'OPERATION');

/** Super Admin, or a Head or Deputy of a Sales department (client decision). */
export const canEditProfiles = (actor: Actor, tree: OrgTree): boolean =>
  isSuperAdmin(actor) ||
  (isWriter(actor) &&
    [...tree.values()].some((n) => n.type === 'DEPARTMENT' && n.departmentKind === 'SALES' && manages(actor, tree, n.id)));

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

/**
 * ADR 0058 §4.4: "Sync status now". Every Sales user, an Operation team Lead (HEAD of a team), an Operation
 * Manager (HEAD of the Operation department or a service line in it) and Super Admin. Operation members do not.
 */
/** ADR 0082: "Sync status now" (every project's status from the current sheet) is Super Admin only. */
export const canSyncStatus = (actor: Actor, _tree: OrgTree): boolean => isWriter(actor) && actor.systemRole === 'SUPER_ADMIN';

// ───────────────────────── Projects ─────────────────────────

export const canAssign = (
  actor: Actor,
  tree: OrgTree,
  project: ProjectRef,
  assignee?: Person,
): boolean => {
  if (!project.teamId || departmentKindOf(tree, project.teamId) !== 'OPERATION') return false;
  if (manages(actor, tree, project.teamId)) {
    if (!assignee) return true;
    const teamId = project.teamId;
    if (isLive(assignee) && assignee.memberships.some((m) => m.unitId === teamId)) return true;
  }
  // ADR 0142: the Leader of an extra Operation team assigns people of their own team only.
  return (project.extraTeamIds ?? []).some(
    (t) => t !== project.teamId && departmentKindOf(tree, t) === 'OPERATION' && manages(actor, tree, t) && (!assignee || (isLive(assignee) && assignee.memberships.some((m) => m.unitId === t))),
  );
};

// ───────────────────────── Sales team scope (ADR 0025) ─────────────────────────

export type SalesScope = { all: boolean; teamIds: string[] };

/**
 * Which sales teams' profiles the person sees through Sales. Super Admin, Viewer and the Sales Head or Manager see every
 * profile, including ones with no team. A Sales sub-department Manager sees the teams below their unit. Every
 * member of a sales team (Lead, station leaders and members alike) sees that team's profiles. Nobody else any.
 */
export const salesTeamScope = (actor: Actor, tree: OrgTree): SalesScope => {
  if (!isLive(actor)) return { all: false, teamIds: [] };
  if (actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER' || isHeadOfDepartment(actor, tree, 'SALES')) {
    return { all: true, teamIds: [] };
  }
  const ids = new Set<string>();
  for (const m of actor.memberships) {
    const u = tree.get(m.unitId);
    if (!u || departmentKindOf(tree, u.id) !== 'SALES') continue;
    if (u.type === 'TEAM') ids.add(u.id);
    else if (u.type === 'SERVICE_LINE' && m.position === 'HEAD') {
      for (const n of tree.values()) if (n.type === 'TEAM' && isAtOrBelow(tree, n.id, u.id)) ids.add(n.id);
    }
  }
  return { all: false, teamIds: [...ids] };
};

/**
 * For the Sales tools (Update Sheet): null means no profile limit; otherwise only profiles of these
 * sales teams. Operation people and everyone outside Sales keep what they saw before.
 */
export const salesProfileLimit = (actor: Actor, tree: OrgTree): string[] | null => {
  if (!isSalesMember(actor, tree) || isOperationMember(actor, tree)) return null;
  const s = salesTeamScope(actor, tree);
  return s.all ? null : s.teamIds;
};

/**
 * ADR 0102 §8: whose profile names the person may list. null means every profile. `led` are Sales teams they lead or
 * manage (every name); `member` are Sales teams where they are a plain member (only the profiles they hold now).
 */
export const salesProfileNames = (actor: Actor, tree: OrgTree): { led: string[]; member: string[] } | null => {
  const limit = salesProfileLimit(actor, tree);
  if (limit === null) return null;
  return { led: limit.filter((t) => leadsSalesTeam(actor, tree, t)), member: limit.filter((t) => !leadsSalesTeam(actor, tree, t)) };
};

/** An active team inside a Sales department. */
export const isSalesTeam = (tree: OrgTree, teamId: string): boolean => {
  const u = tree.get(teamId);
  return !!u && u.type === 'TEAM' && u.isActive && departmentKindOf(tree, teamId) === 'SALES';
};

/** ADR 0099: a team of the Sales department may have several leaders, open or closed. ADR 0106: so may an Operation service line. */
export const mayHaveSeveralLeaders = (tree: OrgTree, unitId: string): boolean => (tree.get(unitId)?.type === 'TEAM' && departmentKindOf(tree, unitId) === 'SALES') || isOpsLine(tree, unitId);

/** Super Admin, the Sales Head, or the Lead (Head) of this exact team. No active check on the team. */
const runsSalesTeam = (actor: Actor, tree: OrgTree, teamId: string): boolean =>
  isWriter(actor) &&
  (actor.systemRole === 'SUPER_ADMIN' ||
    isHeadOfDepartment(actor, tree, 'SALES') ||
    actor.memberships.some((m) => m.unitId === teamId && m.position === 'HEAD'));

/**
 * The team's stations and the Station page (read): everyone whose sales scope covers the team, except its plain
 * members (ADR 0102 §8: the page lists every profile of the team).
 */
export const canSeeSalesTeam = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  if (!isSalesTeam(tree, teamId)) return false;
  const s = salesTeamScope(actor, tree);
  return s.all || (s.teamIds.includes(teamId) && leadsSalesTeam(actor, tree, teamId));
};

/**
 * ADR 0025, T-133: the team's Lead, the Sales Head or a Super Admin create and change the team's stations.
 * A station leader or member gets nothing from that label.
 */
export const canManageSalesTeamProfiles = (actor: Actor, tree: OrgTree, teamId: string): boolean =>
  isSalesTeam(tree, teamId) && runsSalesTeam(actor, tree, teamId);

/**
 * Profiles with no sales team: Super Admin, Viewer and the Sales Head (ADR 0025), and any sales team Lead,
 * who needs the list to claim one (T-133).
 */
export const canSeeUnassignedProfiles = (actor: Actor, tree: OrgTree): boolean =>
  isLive(actor) &&
  (actor.systemRole !== 'USER' ||
    isHeadOfDepartment(actor, tree, 'SALES') ||
    actor.memberships.some((m) => m.position === 'HEAD' && isSalesTeam(tree, m.unitId)));

/** ADR 0036: a MANAGER of the Sales department that holds this team; ADR 0081: or the Head of the Sales sub-department above it. */
const isSalesManagerOf = (actor: Actor, tree: OrgTree, teamId: string): boolean =>
  actor.memberships.some((m) => {
    const u = tree.get(m.unitId);
    if (!u || !isAtOrBelow(tree, teamId, u.id) || u.id === teamId) return false;
    if (m.position === 'MANAGER' && u.type === 'DEPARTMENT' && u.departmentKind === 'SALES') return true;
    return m.position === 'HEAD' && u.type === 'SERVICE_LINE' && departmentKindOf(tree, u.id) === 'SALES';
  });

/** ADR 0098: anyone in the BDT department, whatever their position. */
export const isBdtMember = (actor: Actor, tree: OrgTree): boolean =>
  actor.memberships.some((m) => departmentKindOf(tree, m.unitId) === 'BDT');

/** ADR 0122: a BDT member whose profile access the Super Admin has switched on. */
export const hasBdtProfileAccess = (actor: Actor, tree: OrgTree): boolean => actor.profileAccess === true && isBdtMember(actor, tree);

/** ADR 0098, 0122: Super Admin and the BDT members with profile access manage every Sales profile. */
export const canManageAllProfiles = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) && (isSuperAdmin(actor) || hasBdtProfileAccess(actor, tree));

/** ADR 0036: move profiles into a Sales team. Super Admin, BDT (ADR 0098), or a Sales department Manager. */
export const canMoveTeamProfiles = (actor: Actor, tree: OrgTree, teamId: string): boolean =>
  isWriter(actor) && isSalesTeam(tree, teamId) && (canManageAllProfiles(actor, tree) || isSalesManagerOf(actor, tree, teamId));

/** ADR 0036: add, list and remove a Sales team's profiles. The above, or the team's own Lead. */
export const canEditTeamProfiles = (actor: Actor, tree: OrgTree, teamId: string): boolean =>
  canMoveTeamProfiles(actor, tree, teamId) ||
  (isWriter(actor) && isSalesTeam(tree, teamId) && actor.memberships.some((m) => m.unitId === teamId && m.position === 'HEAD'));

/** ADR 0048: holds a MANAGER position on a Sales department. */
export const isSalesDepartmentManager = (actor: Actor, tree: OrgTree): boolean =>
  actor.memberships.some((m) => {
    const u = tree.get(m.unitId);
    return m.position === 'MANAGER' && u?.type === 'DEPARTMENT' && u.departmentKind === 'SALES';
  });

/** ADR 0048: the Sales teams under the departments this person manages. */
export const salesManagerTeamIds = (actor: Actor, tree: OrgTree): string[] =>
  [...tree.values()].filter((n) => n.type === 'TEAM' && isSalesTeam(tree, n.id) && isSalesManagerOf(actor, tree, n.id)).map((n) => n.id);

/** ADR 0048: profiles with no sales team, the Profiles page and "Add to team…". Super Admin or any Sales department Manager. */
export const canManageUnassignedProfiles = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) && (canManageAllProfiles(actor, tree) || isSalesDepartmentManager(actor, tree));

/** ADR 0098: the Sales teams whose profiles this person may add, rename and remove; null means every team. */
export const profileTeamIds = (actor: Actor, tree: OrgTree): string[] | null =>
  canManageAllProfiles(actor, tree) ? null : [...tree.values()].filter((n) => canEditTeamProfiles(actor, tree, n.id)).map((n) => n.id);

/** ADR 0098: may open More → Profiles: the ones above and every Sales team Lead (own teams only). */
export const canOpenProfilesPage = (actor: Actor, tree: OrgTree): boolean => {
  const teams = profileTeamIds(actor, tree);
  return teams === null || teams.length > 0 || canManageUnassignedProfiles(actor, tree);
};

/** ADR 0048: take a profile out of the team that holds it, as part of a move. No active check on that team. */
export const canMoveProfileFrom = (actor: Actor, tree: OrgTree, fromTeamId: string): boolean =>
  isWriter(actor) && (canManageAllProfiles(actor, tree) || isSalesManagerOf(actor, tree, fromTeamId));

/** ADR 0048: projects with no sales team ("No team" filter). Super Admin, the Sales Head or a Sales Manager. */
export const canSeeNoTeamProjects = (actor: Actor, tree: OrgTree): boolean =>
  isLive(actor) && (actor.systemRole === 'SUPER_ADMIN' || isHeadOfDepartment(actor, tree, 'SALES') || isSalesDepartmentManager(actor, tree));

/**
 * ADR 0048: rename or delete a profile. Its team's editors (Super Admin, the Sales Manager over the team, the
 * team's Lead); a profile with no team, Super Admin or a Sales Manager.
 */
export const canChangeProfile = (actor: Actor, tree: OrgTree, salesTeamId: string | null): boolean =>
  (isWriter(actor) && isSuperAdmin(actor)) ||
  (salesTeamId === null ? canManageUnassignedProfiles(actor, tree) : canEditTeamProfiles(actor, tree, salesTeamId));

/**
 * Put a profile in a sales team (and maybe a station). A profile with a team moves only by the Lead of the
 * team that holds it, the Sales Head or a Super Admin. An unassigned profile is claimed by the receiving
 * team's Lead (or the same two above).
 */
export const canPlaceProfile = (actor: Actor, tree: OrgTree, fromTeamId: string | null, toTeamId: string): boolean => {
  if (!isSalesTeam(tree, toTeamId)) return false;
  // ADR 0048 (ADR 0036 wins over ADR 0025): claiming a free profile is an add; a station change inside the team
  // stays with whoever runs it; a change of team is a move, checked on both teams. A Lead never moves one.
  if (fromTeamId === null) return canEditTeamProfiles(actor, tree, toTeamId);
  if (fromTeamId === toTeamId) return canManageSalesTeamProfiles(actor, tree, toTeamId);
  return canMoveTeamProfiles(actor, tree, toTeamId) && canMoveProfileFrom(actor, tree, fromTeamId);
};

/**
 * T-334 / ADR 0071 §6: the person leads the Sales team or a unit above it (Head, Deputy or Manager), so they are not
 * a plain member of it. The same split as the Work module's `salesMemberTeams`.
 */
export const leadsSalesTeam = (actor: Actor, tree: OrgTree, teamId: string): boolean =>
  isLive(actor) && actor.memberships.some((m) => m.position !== 'MEMBER' && isAtOrBelow(tree, teamId, m.unitId));

/**
 * ADR 0025: Sales sees a project only through its profile's sales team. Operation sees it by the delivering
 * team, its Manager and Head (ADR 0024). Holding a Head position elsewhere no longer opens every project.
 */
export const canSeeProject = (actor: Actor, tree: OrgTree, project: ProjectRef): boolean => {
  if (!isLive(actor)) return false;
  const sales = salesTeamScope(actor, tree);
  if (sales.all) return true;
  // T-334 / ADR 0071 §6: a plain member of the Sales team sees it only while holding the profile.
  if (project.salesTeamId && sales.teamIds.includes(project.salesTeamId)) {
    if (leadsSalesTeam(actor, tree, project.salesTeamId) || (project.holderIds ?? []).includes(actor.id)) return true;
  }
  if (project.noSalesTeam === true && canSeeNoTeamProjects(actor, tree)) return true;
  const teamId = project.teamId;
  if (!teamId) return false;
  // U-21: undecided, denied until decided (Co-leader seeing other teams' projects).
  // ADR 0142: an extra Operation team counts as the main team does.
  return [teamId, ...(project.extraTeamIds ?? [])].some((t) => actor.memberships.some((m) => m.unitId === t) || manages(actor, tree, t));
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

/**
 * Rule `canSeeProjectIssue` (ADR 0024, ADR 0025): the issues of a project are seen by the project's team
 * (members and Leader), the Manager or Head above that team, the people of the sales team that holds the
 * project's profile, a Sales sub-department Manager above it, the Sales Head, Super Admin and Viewers.
 * Holding a Head position in another department gives nothing. Today this is the same set as
 * `canSeeProject`; it is its own rule so issue visibility can move without touching chat and projects.
 */
export const canSeeProjectIssue = (actor: Actor, tree: OrgTree, project: ProjectRef): boolean =>
  canSeeProject(actor, tree, project);

/**
 * Rule `canSeeIssue`: a project's issue follows `canSeeProjectIssue`. An issue with no project is seen
 * by Super Admin, Viewers, the person who raised it, the Sales Head and the service line's Manager.
 */
export const canSeeIssue = (actor: Actor, tree: OrgTree, issue: IssueRef, createdById: string): boolean => {
  if (!isLive(actor)) return false;
  if (issue.project) return canSeeProjectIssue(actor, tree, issue.project);
  if (actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER') return true;
  if (createdById === actor.id || isHeadOfDepartment(actor, tree, 'SALES')) return true;
  return manages(actor, tree, issue.serviceLineId);
};

/**
 * Rule `canResolveIssue` (ADR 0024): anyone who can see the issue and is a writer (not a Viewer).
 * Every action is logged with the person; that log is the control. `createdById` matters only for an
 * issue with no project, which its raiser may see.
 */
export const canResolveIssue = (actor: Actor, tree: OrgTree, issue: IssueRef, createdById = ''): boolean =>
  isWriter(actor) && canSeeIssue(actor, tree, issue, createdById);

/** What a route checks: a note and the rule. No tool grant (ADR 0024 ends U-16 for status changes). */
export const canChangeIssueStatus = (
  actor: Actor,
  tree: OrgTree,
  issue: IssueRef,
  note: string | null | undefined,
  createdById = '',
): boolean => !!note && note.trim().length > 0 && canResolveIssue(actor, tree, issue, createdById);

// ───────────────────────── Chat ─────────────────────────

/** Chat holds groups and project groups only (ADR 0030): an old one-to-one chat gives nobody a role. */
export const isOpenChat = (c: Pick<ConversationRef, 'type'>): boolean => c.type !== 'DIRECT';

export const chatRoleOf = (actor: Actor, c: ConversationRef): ChatRole | null =>
  isOpenChat(c) ? (c.members.find((m) => m.userId === actor.id)?.role ?? null) : null;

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

/** ADR 0032 (decides U-29): in a project group any member adds; in a normal group the Owner and Admins. */
export const canAddConversationMember = (
  actor: Actor,
  c: ConversationRef,
  target: Person,
): boolean =>
  isWriter(actor) &&
  (c.type === 'PROJECT' ? chatRoleOf(actor, c) !== null : c.type === 'GROUP' && isChatManager(actor, c)) &&
  isLive(target) &&
  !c.members.some((m) => m.userId === target.id);

/** ADR 0032: a project group member added by hand; the sales person, team and assignees are added by the system. */
const addedByHand = (c: ConversationRef, userId: string): boolean =>
  !!c.members.find((m) => m.userId === userId)?.addedById;

export const canRemoveConversationMember = (
  actor: Actor,
  c: ConversationRef,
  targetUserId: string,
): boolean => {
  if (!isWriter(actor) || targetUserId === actor.id) return false;
  // ADR 0032: in a project group any member removes someone added by hand, never a system-added member.
  if (c.type === 'PROJECT') return chatRoleOf(actor, c) !== null && addedByHand(c, targetUserId);
  if (c.type !== 'GROUP' || !isChatManager(actor, c)) return false;
  // WhatsApp way (U-26, U-27, decided 2026-11-28): the Owner and Admins remove Members and other
  // Admins; nobody removes the Owner. Leaving yourself is "Exit group".
  const role = c.members.find((m) => m.userId === targetUserId)?.role;
  return role === 'MEMBER' || role === 'ADMIN';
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

/** The Owner and any Admin dismiss another Admin (U-27, U-28, decided 2026-11-28). Never the Owner, never oneself. */
export const canDemoteAdmin = (actor: Actor, c: ConversationRef, targetUserId: string): boolean =>
  isWriter(actor) &&
  c.type === 'GROUP' &&
  isChatManager(actor, c) &&
  targetUserId !== actor.id &&
  c.members.find((m) => m.userId === targetUserId)?.role === 'ADMIN';

export const canLeaveConversation = (actor: Actor, c: ConversationRef): boolean => {
  const role = chatRoleOf(actor, c);
  // ADR 0032: someone added to a project group by hand may leave it; the system-added members stay.
  if (isWriter(actor) && c.type === 'PROJECT' && role !== null) return addedByHand(c, actor.id);
  if (!isWriter(actor) || c.type !== 'GROUP' || role === null) return false;
  // The Owner hands the group over first. Only a lone Owner may leave (the group is then deleted).
  return role !== 'OWNER' || c.members.length === 1;
};

export const canTransferOwnership = (actor: Actor, c: ConversationRef, targetUserId: string): boolean =>
  isWriter(actor) &&
  c.type === 'GROUP' &&
  chatRoleOf(actor, c) === 'OWNER' &&
  targetUserId !== actor.id &&
  c.members.some((m) => m.userId === targetUserId);

export const canEditMessage = (actor: Actor, c: ConversationRef, msg: MessageRef): boolean =>
  isWriter(actor) && chatRoleOf(actor, c) !== null && msg.senderId === actor.id;

/** Own messages, or any message when the actor is the Owner or an Admin of the group (chat spec C-2). */
export const canDeleteMessage = (actor: Actor, c: ConversationRef, msg: MessageRef): boolean =>
  canEditMessage(actor, c, msg) || (isWriter(actor) && isChatManager(actor, c));

export const canReactToMessage = (actor: Actor, c: ConversationRef): boolean =>
  isWriter(actor) && chatRoleOf(actor, c) !== null;

/** Owner and Admins pin and unpin. */
export const canPinMessage = (actor: Actor, c: ConversationRef): boolean => isWriter(actor) && isChatManager(actor, c);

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

/**
 * ADR 0036: who reads a team's activity log. Super Admin; a department Manager or a service line or department
 * Head or Deputy above the team; the team's own Lead.
 */
export const canReadTeamActivity = (actor: Actor, tree: OrgTree, teamId: string): boolean => {
  if (!isWriter(actor)) return false;
  const team = tree.get(teamId);
  if (!team || team.type !== 'TEAM') return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return actor.memberships.some((m) => {
    if (m.unitId === teamId) return m.position === 'HEAD';
    const u = unitOf(tree, m);
    return m.position !== 'MEMBER' && (u?.type === 'DEPARTMENT' || u?.type === 'SERVICE_LINE') && isAtOrBelow(tree, teamId, m.unitId);
  });
};

// ───────────────────────── Role of the version 2 screens (ADR 0102) ─────────────────────────

export type FlowRole = 'SUPER_ADMIN' | 'VIEWER' | 'OPS_MANAGER' | 'OPS_LEADER' | 'OPS_MEMBER' | 'SALES_LEADER' | 'SALES_MEMBER' | 'BDT' | 'NONE';

/**
 * Which set of screens the person gets. Someone with several posts gets the highest: a leading post first, then a
 * plain one. It only shapes the screens; every route still checks its own rule.
 */
export const flowRoleOf = (actor: Actor, tree: OrgTree): FlowRole => {
  if (!isLive(actor)) return 'NONE';
  if (actor.systemRole === 'SUPER_ADMIN') return 'SUPER_ADMIN';
  if (actor.systemRole === 'VIEWER') return 'VIEWER';
  const posts = actor.memberships.flatMap((m) => {
    const unit = tree.get(m.unitId);
    return unit?.isActive ? [{ kind: departmentKindOf(tree, unit.id), team: unit.type === 'TEAM', leads: m.position !== 'MEMBER' }] : [];
  });
  if (posts.some((p) => p.kind === 'OPERATION' && p.leads && !p.team)) return 'OPS_MANAGER';
  if (posts.some((p) => p.kind === 'OPERATION' && p.leads)) return 'OPS_LEADER';
  if (posts.some((p) => p.kind === 'SALES' && p.leads)) return 'SALES_LEADER';
  if (posts.some((p) => p.kind === 'OPERATION')) return 'OPS_MEMBER';
  if (posts.some((p) => p.kind === 'SALES')) return 'SALES_MEMBER';
  return posts.some((p) => p.kind === 'BDT') ? 'BDT' : 'NONE';
};
