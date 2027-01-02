import type { Prisma } from '../../../generated/prisma/client';
import { ancestorsOf, departmentKindOf, isAtOrBelow, isLive, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { assignedToWhere } from './work.assignees';
import { foreignCategories, noTeamWhere } from './work.lines';

// ADR 0033: who sees a project on My Work and for which side they act. A project reaches one Operation team
// (Project.teamId) and one Sales team (the profile's salesTeamId). A person acts for a side when they are in
// that team, or a Head, Deputy or Manager of a unit above it (leader of the team = its Head; manager = the Head of
// the sub-department, or a MANAGER of the Sales or BDT department, ADR 0036). Super Admin and Viewer see every project read-only unless they are in one of the teams.

export type Side = 'OPERATION' | 'SALES';
export const otherSide = (s: Side): Side => (s === 'OPERATION' ? 'SALES' : 'OPERATION');
export const SIDE_LABEL: Record<Side, string> = { OPERATION: 'Operation', SALES: 'Sales' };

export type WorkScope = {
  /** Sees every project (Super Admin, Viewer). */
  all: boolean;
  opsTeams: Set<string>;
  salesTeams: Set<string>;
  /** Teams the person leads or manages (Head or Deputy on the team or a unit above it): may take over. */
  leads: Set<string>;
  /** Head or Deputy of an Operation service line or department (ADR 0035: sees projects with no team, read-only). */
  opsManager: boolean;
  /** T-279 / ADR 0060 §5.3: Sales teams the person reaches only as a plain member (no Head, Deputy or Manager role over them). */
  salesMemberTeams: Set<string>;
  /** Profiles the person holds now (open ProfileHold), read from the database on this request by `listScope`. */
  held?: string[];
  /** The person (null for a scope with no live actor). T-294: the assignee and helper links are matched on it. */
  userId: string | null;
  /**
   * T-294 / ADR 0060 §6.3: Operation teams the person reaches only as a plain member (no Head, Deputy or Manager role
   * over them). On these teams they reach only projects where they are the assignee of an order or a helper.
   */
  opsMemberTeams: Set<string>;
  /**
   * ADR 0065: Operation teams the person manages from above (Head or Deputy of the Operation service line or
   * department the team sits in). A team's own Head or Deputy is not in it.
   */
  opsManagedTeams: Set<string>;
  /** ADR 0106: sheet categories of other Managers' service lines; a project without a team in one of them is not theirs. */
  otherCategories: string[];
  /**
   * ADR 0104: the BDT department's unit id, for everyone (null when the portal has none). A BDT order is a project whose
   * Operation side is this unit.
   */
  bdtTeam: string | null;
  /** ADR 0104: the person is in BDT, so they act for the Operation side on every BDT order. */
  bdtMember: boolean;
  /** ADR 0121: a live Super Admin; writes in every thread where they are on neither team. */
  superAdmin: boolean;
};

export const bdtTeamOf = (tree: OrgTree): string | null => [...tree.values()].find((u) => u.type === 'DEPARTMENT' && u.departmentKind === 'BDT')?.id ?? null;
/** ADR 0104: the project is a BDT order, not work of an Operation team. */
export const isBdtProject = (scope: Pick<WorkScope, 'bdtTeam'>, p: { teamId: string | null }): boolean => !!p.teamId && p.teamId === scope.bdtTeam;
/** ADR 0104: the Order ID of a BDT order is BDT's own note; Sales works with the client and profile names only. */
export const hidesBdtOrderId = (scope: Pick<WorkScope, 'bdtTeam' | 'all' | 'bdtMember'>, p: { teamId: string | null }): boolean => isBdtProject(scope, p) && !scope.all && !scope.bdtMember;

export const workScope = (actor: Actor, tree: OrgTree): WorkScope => {
  const scope: WorkScope = {
    all: isLive(actor) && (actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER'),
    opsTeams: new Set(),
    salesTeams: new Set(),
    leads: new Set(),
    opsManager: false,
    salesMemberTeams: new Set(),
    userId: isLive(actor) ? actor.id : null,
    opsMemberTeams: new Set(),
    opsManagedTeams: new Set(),
    otherCategories: [],
    bdtTeam: bdtTeamOf(tree),
    bdtMember: false,
    superAdmin: isLive(actor) && actor.systemRole === 'SUPER_ADMIN',
  };
  if (!isLive(actor)) return scope;
  const lines = new Set<string>();
  for (const m of actor.memberships) {
    const u = tree.get(m.unitId);
    if (!u) continue;
    const kind = departmentKindOf(tree, u.id);
    // ADR 0104: everyone in BDT has the same access to every BDT order; it is nobody's own.
    if (kind === 'BDT' && scope.bdtTeam) {
      scope.bdtMember = true;
      scope.opsTeams.add(scope.bdtTeam);
      scope.leads.add(scope.bdtTeam);
    }
    if (kind !== 'OPERATION' && kind !== 'SALES') continue;
    const target = kind === 'OPERATION' ? scope.opsTeams : scope.salesTeams;
    const lead = m.position !== 'MEMBER';
    const manager = lead && kind === 'OPERATION' && (u.type === 'SERVICE_LINE' || u.type === 'DEPARTMENT');
    if (manager) {
      scope.opsManager = true;
      for (const n of tree.values()) if (n.type === 'SERVICE_LINE' && isAtOrBelow(tree, n.id, u.id)) lines.add(n.id);
    }
    for (const n of tree.values()) {
      if (n.type !== 'TEAM') continue;
      const inside = n.id === u.id || (lead && isAtOrBelow(tree, n.id, u.id));
      if (!inside) continue;
      target.add(n.id);
      if (lead) scope.leads.add(n.id);
      if (manager) scope.opsManagedTeams.add(n.id);
    }
  }
  if (scope.opsManager) scope.otherCategories = foreignCategories(tree, lines);
  for (const t of scope.salesTeams) if (!scope.leads.has(t)) scope.salesMemberTeams.add(t);
  for (const t of scope.opsTeams) if (!scope.leads.has(t)) scope.opsMemberTeams.add(t);
  return scope;
};

/**
 * T-294 / ADR 0060 §6.3: "the person is linked to this project on the Operation side": the assignee of any of its
 * orders, or a helper a Lead added. A Prisma filter, so it is read from the database on every request; a reassign or
 * a helper removal takes the project away on the next call.
 */
export const opsLinkWhere = (userId: string | null): Prisma.ProjectWhereInput =>
  userId ? { OR: [{ orders: { some: assignedToWhere(userId) } }, { helpers: { some: { userId } } }] } : { id: { in: [] } };

/** The Operation part of the rule: every project of a team the person leads or manages; on a member-only team, linked ones. */
const opsWhere = (scope: WorkScope): Prisma.ProjectWhereInput[] => {
  const led = [...scope.opsTeams].filter((t) => !scope.opsMemberTeams.has(t));
  const member = [...scope.opsMemberTeams];
  // The project's own team or its current order's Delivered By team (the My tickets board rule), so a ticket
  // listed for the team also opens for it.
  // ADR 0142: an extra Operation team of the project counts as its main team does.
  const team = (ids: string[]): Prisma.ProjectWhereInput => ({ OR: [{ teamId: { in: ids } }, { currentOrder: { deliveredByTeamId: { in: ids } } }, extraTeamWhere(ids)] });
  return [team(led), ...(member.length ? [{ OR: [{ AND: [team(member), opsLinkWhere(scope.userId)] }, standInWhere(scope.userId, member)] }] : [])];
};

/** ADR 0142: the project has one of these teams as an extra Operation team. */
export const extraTeamWhere = (ids: string[]): Prisma.ProjectWhereInput => ({ extraTeams: { some: { teamId: { in: ids } } } });

/**
 * ADR 0102: a member standing in for their team's away Leader reaches every project of that team, as the Leader does,
 * while a `lead_backups` row covers today (Asia/Dhaka). A database filter read on every request, so the access ends
 * with the cover. Only teams the person is in; other teams and the Sales side are untouched.
 */
const standInWhere = (userId: string | null, teams: string[], now: Date = new Date()): Prisma.ProjectWhereInput => {
  if (!userId) return { id: { in: [] } };
  const day = new Date(`${new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00.000Z`);
  const covers = { leadBackups: { some: { backupUserId: userId, awayFrom: { lte: day }, awayTo: { gte: day } } } };
  return { OR: [{ teamId: { in: teams }, team: covers }, { currentOrder: { deliveredByTeamId: { in: teams }, deliveredByTeam: covers } }, { extraTeams: { some: { teamId: { in: teams }, team: covers } } }] };
};

/**
 * T-334 / ADR 0071 §6 (replaces ADR 0060 §5.3 for opening): the Sales part of the rule. Every project of a Sales team
 * the person leads or manages; on a member-only Sales team, only projects of profiles they hold now. The hold is a
 * database filter, so a release, a take-over or a shift change takes the projects away on the next request.
 */
const salesWhere = (scope: WorkScope): Prisma.ProjectWhereInput[] => {
  const led = [...scope.salesTeams].filter((t) => !scope.salesMemberTeams.has(t));
  const member = [...scope.salesMemberTeams];
  return [
    { profile: { salesTeamId: { in: led } } },
    ...(member.length && scope.userId
      ? [{ profile: { salesTeamId: { in: member }, holds: { some: { userId: scope.userId, endedAt: null } } } }]
      : []),
  ];
};

/**
 * T-279 / ADR 0060 §5.3: the scope for project lists and counts. Adds the profiles the person holds now, read on
 * every call (never cached), so a released profile leaves the list on the next request. Only Sales members need it.
 */
export const listScope = async (db: Pick<Prisma.TransactionClient, 'profileHold'>, actor: Actor, tree: OrgTree): Promise<WorkScope> => {
  const scope = workScope(actor, tree);
  if (scope.all || scope.salesMemberTeams.size === 0) return scope;
  const rows = await db.profileHold.findMany({
    where: { userId: actor.id, endedAt: null, profile: { salesTeamId: { in: [...scope.salesMemberTeams] } } },
    select: { profileId: true },
  });
  return { ...scope, held: rows.map((r) => r.profileId) };
};

export type ProjectSides = {
  teamId: string | null;
  salesTeamId: string | null;
  /**
   * T-294: the person is the assignee of an order or a helper on this project, as read from the database on this
   * request. Needed to see a project of a member-only Operation team; left out, the check fails closed.
   */
  opsLinked?: boolean;
  /**
   * T-334 / ADR 0071 §6: the person holds the project's profile now, as read from the database on this request.
   * Needed on a Sales team the person reaches only as a member; left out, the check fails closed.
   */
  salesHeld?: boolean;
  /** ADR 0096: the people who kept this project's thread after it moved to another Operation team. */
  followerIds?: string[];
  /** ADR 0142: the project's extra Operation teams; each counts as the main team does. Left out: none. */
  extraTeamIds?: string[];
};

/** ADR 0142: every Operation team of the project, the main team first. */
export const projectTeamIds = (p: { teamId: string | null; extraTeamIds?: string[] }): string[] => [
  ...(p.teamId ? [p.teamId] : []),
  ...(p.extraTeamIds ?? []).filter((t) => t !== p.teamId),
];

/** ADR 0096: the person kept this thread after a team change (and has not left it). */
export const follows = (scope: WorkScope, p: ProjectSides): boolean => !!scope.userId && !!p.followerIds?.includes(scope.userId);

/** T-294: the project's Operation team counts for this person (led team, or member-only team with a link). */
const reachesOps = (scope: WorkScope, p: ProjectSides): boolean =>
  projectTeamIds(p).some((t) => scope.opsTeams.has(t) && (!scope.opsMemberTeams.has(t) || p.opsLinked === true));

/** T-334 / ADR 0071 §6: the project's Sales team counts for this person (led team, or member-only team with a hold). */
const reachesSales = (scope: WorkScope, p: ProjectSides): boolean =>
  !!p.salesTeamId && scope.salesTeams.has(p.salesTeamId) && (!scope.salesMemberTeams.has(p.salesTeamId) || p.salesHeld === true);

/**
 * The side the person acts for on this project, or null (read-only or not in scope). Callers pass rows they read
 * through `projectWhere` / `projectListWhere` (which check the Operation link in the database), so the Operation
 * side here is the team test only.
 */
export const sideOn = (scope: WorkScope, p: ProjectSides): Side | null => {
  // ADR 0096: a follower acts for Operation, as they did before the project changed team.
  // ADR 0106: until there is a team, the Operation Managers who see the project write for Operation.
  // ADR 0142: an extra Operation team acts for Operation as the main team does.
  const ops = projectTeamIds(p).some((t) => scope.opsTeams.has(t)) || (!p.teamId && scope.opsManager) || follows(scope, p);
  const sales = !!p.salesTeamId && scope.salesTeams.has(p.salesTeamId);
  if (ops && !sales) return 'OPERATION';
  if (sales && !ops) return 'SALES';
  return null;
};

/**
 * `noTeam`: also let an Operation manager see projects with no team (ADR 0035, read-only). T-294: on a member-only
 * Operation team only with `opsLinked` (fails closed without it).
 */
export const canSeeWorkProject = (scope: WorkScope, p: ProjectSides, opts: { noTeam?: boolean } = {}): boolean =>
  scope.all ||
  reachesOps(scope, p) ||
  follows(scope, p) ||
  reachesSales(scope, p) ||
  (!!opts.noTeam && scope.opsManager && !p.teamId);

/**
 * ADR 0121: a Super Admin on neither team of the project writes in its thread. They act for Sales (issues, meetings,
 * replies), post Draft and Delivery as Operation, and their plain messages move no turn (`adminPostSide`).
 */
export const adminActs = (actor: Actor, scope: WorkScope, p: ProjectSides): boolean => isWriter(actor) && scope.superAdmin && sideOn(scope, p) === null;

/** The person can act (post, tap a status) for a side on this project. Viewers never act. */
export const actingSide = (actor: Actor, scope: WorkScope, p: ProjectSides): Side | null =>
  isWriter(actor) ? (sideOn(scope, p) ?? (scope.superAdmin ? 'SALES' : null)) : null;

/** Leader or manager of the team that receives the item. */
export const canTakeOver = (scope: WorkScope, receivingTeamId: string | null): boolean =>
  !!receivingTeamId && scope.leads.has(receivingTeamId);

/** The Leader of the project's Operation team or the Operation Manager above it (ADR 0102 §16: resolves an issue). With no team yet, any Operation Manager. */
export const leadsOperation = (scope: WorkScope, teamId: string | null): boolean => (teamId ? scope.opsTeams.has(teamId) && scope.leads.has(teamId) : scope.opsManager);

/** Leader or manager of either team on the project. */
export const leadsProject = (scope: WorkScope, p: ProjectSides): boolean =>
  projectTeamIds(p).some((t) => scope.leads.has(t)) || (!!p.salesTeamId && scope.leads.has(p.salesTeamId));

/**
 * ADR 0035: who may move the project to another Operation team. Viewers never; Super Admin always; a leader or
 * manager of the current Operation team; any Sales user of the project's Sales team; an Operation manager while
 * the project has no team.
 */
/**
 * ADR 0065: who may change a project's Operation team. Super Admin; anyone on the project's Sales team; on the
 * Operation side only an Operation Manager above the team (any Operation Manager while there is no team yet).
 * Operation members and Team Leads never.
 */
export const canChangeTeam = (actor: Actor, scope: WorkScope, p: ProjectSides): boolean => {
  if (!isWriter(actor) || isBdtProject(scope, p)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (p.salesTeamId && scope.salesTeams.has(p.salesTeamId)) return true;
  if (p.teamId) return scope.opsManagedTeams.has(p.teamId);
  return scope.opsManager;
};

/**
 * ADR 0058 §3.4: who may press "Sync from KAM". Viewers never; Super Admin; the project's Sales team (members,
 * Lead, Managers above it); anyone on an Operation team of the project, main or extra (ADR 0142). With no
 * Operation team yet, every Operation Manager.
 */
export const canKamFill = (actor: Actor, scope: WorkScope, p: ProjectSides): boolean => {
  // ADR 0104: a BDT order has no row in the KAM sheet.
  if (!isWriter(actor) || isBdtProject(scope, p)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (p.salesTeamId && scope.salesTeams.has(p.salesTeamId)) return true;
  // 2026-12-14: anyone on the project's Operation team (member, Lead, Manager above) may sync it too.
  // ADR 0142 follow-up: the same for every extra Operation team on the project.
  if (projectTeamIds(p).some((t) => scope.leads.has(t) || scope.opsTeams.has(t))) return true;
  if (p.teamId) return false;
  return scope.opsManager;
};

/**
 * ADR 0090: who may move a delivered project to Maintenance. Viewers never; Super Admin; anyone who acts for the
 * project's Sales team (members, Lead, leaders and Managers above it). Operation never.
 */
export const canMarkMaintenance = (actor: Actor, scope: WorkScope, p: ProjectSides): boolean => {
  if (!isWriter(actor) || isBdtProject(scope, p)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return !!p.salesTeamId && scope.salesTeams.has(p.salesTeamId);
};

/**
 * ADR 0092: who may add or change a meeting's recording link. Viewers never; Super Admin; anyone who acts for the
 * project's Sales team (members, Lead, leaders and Managers above it). Operation never.
 */
export const canSetRecordingLink = (actor: Actor, scope: WorkScope, p: Pick<ProjectSides, 'salesTeamId'>): boolean => {
  if (!isWriter(actor)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  return !!p.salesTeamId && scope.salesTeams.has(p.salesTeamId);
};

/**
 * Projects the person sees, as a Prisma filter. A project with no team reaches Operation people only when
 * `noTeam` is asked for, and then only Operation managers (ADR 0035). T-294 / ADR 0060 §6.3: an Operation member
 * reaches only the projects of their team where they are an order's assignee or a helper (`opsLinkWhere`), for
 * lists, search, open, items, files, orders, tickets and counts alike; Leads and Managers keep every project of the
 * teams under them. T-334 / ADR 0071 §6: the same for a Sales member and the profiles they hold now (`salesWhere`).
 */
export const projectWhere = (scope: WorkScope, opts: { noTeam?: boolean; followers?: boolean } = {}): Prisma.ProjectWhereInput =>
  scope.all
    ? {}
    : {
        OR: [
          ...opsWhere(scope),
          ...salesWhere(scope),
          // ADR 0096: the threads the person kept after their project changed team. Issues leave them out (ADR 0102 §16).
          ...(scope.userId && opts.followers !== false ? [{ followers: { some: { userId: scope.userId } } }] : []),
          ...(opts.noTeam && scope.opsManager ? [noTeamWhere(scope.otherCategories)] : []),
        ],
      };

/**
 * T-279: "is this project in my list?". Since T-334 / ADR 0071 §6 this is the same rule as `projectWhere`: on a Sales
 * team the person reaches only as a member, only the projects of profiles they hold now, for lists, counts, opening,
 * items, files, tickets and search alike.
 */
export const projectListWhere = (scope: WorkScope, opts: { noTeam?: boolean } = {}): Prisma.ProjectWhereInput => projectWhere(scope, opts);

/** ADR 0034: Head or Deputy of a service line or department in Sales or Operation; ADR 0036: a Sales department Manager. */
export const isManager = (actor: Actor, tree: OrgTree): boolean => ledUnits(actor, tree).length > 0;

const ledUnits = (actor: Actor, tree: OrgTree) => {
  if (!isLive(actor)) return [];
  return actor.memberships
    .filter((m) => m.position !== 'MEMBER')
    .map((m) => tree.get(m.unitId))
    .filter((u): u is NonNullable<typeof u> => {
      if (!u || (u.type !== 'SERVICE_LINE' && u.type !== 'DEPARTMENT')) return false;
      const kind = departmentKindOf(tree, u.id);
      return kind === 'OPERATION' || kind === 'SALES';
    });
};

/** Teams below the units the person leads as manager. */
export const managedTeamIds = (actor: Actor, tree: OrgTree): string[] => {
  const units = ledUnits(actor, tree);
  if (units.length === 0) return [];
  return [...tree.values()].filter((n) => n.type === 'TEAM' && units.some((u) => isAtOrBelow(tree, n.id, u.id))).map((n) => n.id);
};

/**
 * ADR 0034 filters. Team IDs are cut to the caller's scope, profile IDs to profiles of the caller's Sales teams.
 * An empty result after cutting counts as no filter. A project matches a team by its Operation team or its
 * profile's Sales team, and a profile by Project.profileId.
 */
export const workFilterWhere = async (
  db: Pick<Prisma.TransactionClient, 'profile'>,
  scope: WorkScope,
  f: { teamIds?: string[]; profileIds?: string[]; opsTeamIds?: string[]; salesTeamIds?: string[] },
): Promise<Prisma.ProjectWhereInput> => {
  const and: Prisma.ProjectWhereInput[] = [];
  const teams = (f.teamIds ?? []).filter((id) => scope.all || scope.opsTeams.has(id) || scope.salesTeams.has(id));
  if (teams.length) and.push({ OR: [{ teamId: { in: teams } }, { profile: { salesTeamId: { in: teams } } }] });
  // ADR 0098: one filter per side. Teams of a side are joined with OR, the two sides with AND. The caller's scope is applied next to this.
  if (f.opsTeamIds?.length) and.push({ teamId: { in: f.opsTeamIds } });
  if (f.salesTeamIds?.length) and.push({ profile: { salesTeamId: { in: f.salesTeamIds } } });
  if (f.profileIds?.length) {
    const rows = await db.profile.findMany({
      where: { id: { in: f.profileIds }, ...(scope.all ? {} : { salesTeamId: { in: [...scope.salesTeams] } }) },
      select: { id: true },
    });
    if (rows.length) and.push({ profileId: { in: rows.map((r) => r.id) } });
  }
  return and.length ? { AND: and } : {};
};

/** Items waiting on the person's side(s): sent by the other side to a team they act for. */
export const waitingOnMeWhere = (scope: WorkScope): Prisma.WorkItemWhereInput => {
  const base: Prisma.WorkItemWhereInput = { status: { in: ['NEW', 'ACKNOWLEDGED'] }, cancelledAt: null };
  if (scope.opsTeams.size === 0 && scope.salesTeams.size === 0) return scope.all ? base : { id: { in: [] } };
  return {
    ...base,
    OR: [
      { fromSide: 'SALES', project: { teamId: { in: [...scope.opsTeams] } } },
      { fromSide: 'OPERATION', project: { profile: { salesTeamId: { in: [...scope.salesTeams] } } } },
    ],
  };
};

/**
 * Active people of a side on a project: the team's members, the Heads and Deputies of the units between it and
 * the department, and (ADR 0036) the Managers of a Sales or BDT department above it.
 */
export const sidePeopleIds = async (
  db: Prisma.TransactionClient,
  tree: OrgTree,
  teamId: string | null,
  opts: { leadersOnly?: boolean } = {},
): Promise<string[]> => {
  if (!teamId || !tree.has(teamId)) return [];
  // ADR 0104: BDT has no Leader role, so everyone in it counts, whatever is asked for.
  if (teamId === bdtTeamOf(tree)) {
    const units = [...tree.values()].filter((n) => isAtOrBelow(tree, n.id, teamId)).map((n) => n.id);
    const people = await db.membership.findMany({ where: { unitId: { in: units }, user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { userId: true } });
    return [...new Set(people.map((r) => r.userId))];
  }
  const chain = ancestorsOf(tree, teamId).filter((u) => u.id !== teamId);
  const above = chain.filter((u) => u.type !== 'DEPARTMENT').map((u) => u.id);
  const departments = chain.filter((u) => u.type === 'DEPARTMENT').map((u) => u.id);
  const rows = await db.membership.findMany({
    where: {
      OR: [
        { unitId: teamId, ...(opts.leadersOnly ? { position: { in: ['HEAD' as const, 'DEPUTY' as const] } } : {}) },
        ...(above.length ? [{ unitId: { in: above }, position: { in: ['HEAD' as const, 'DEPUTY' as const] } }] : []),
        ...(departments.length ? [{ unitId: { in: departments }, position: 'MANAGER' as const }] : []),
      ],
      user: { accountStatus: 'ACTIVE', deletedAt: null },
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
};
