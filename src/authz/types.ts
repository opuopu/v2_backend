// Plain shapes the rule functions work on. No Prisma import here, so rules stay pure
// and unit-testable. The string unions mirror the enums in prisma/schema.prisma.

export type SystemRole = 'SUPER_ADMIN' | 'VIEWER' | 'USER';
export type AccountStatus = 'INVITED' | 'ACTIVE' | 'BLOCKED';
export type UnitType = 'DEPARTMENT' | 'SERVICE_LINE' | 'TEAM';
export type DepartmentKind = 'SALES' | 'OPERATION' | 'BDT';
export type Position = 'HEAD' | 'DEPUTY' | 'MEMBER' | 'MANAGER';
export type ChatRole = 'OWNER' | 'ADMIN' | 'MEMBER';
export type ConversationType = 'GROUP' | 'DIRECT' | 'PROJECT';
export type ToolPermission =
  | 'UPDATE_SHEET_CREATE'
  | 'UPDATE_SHEET_TL_CHECK'
  | 'UPDATE_SHEET_DONE'
  | 'ISSUE_CREATE'
  | 'ISSUE_UPDATE'
  | 'ANNOUNCEMENT_CREATE';

export type MembershipRef = { unitId: string; position: Position };

/** A user the rules reason about: the caller, or the target of an action. */
export type Person = {
  id: string;
  systemRole: SystemRole;
  accountStatus: AccountStatus;
  deleted: boolean;
  memberships: MembershipRef[];
};

/** The caller, as built by requireActor(). */
export type Actor = Person & {
  toolPermissions: ToolPermission[];
  isComplaintManager: boolean;
  /** ADR 0122: a BDT member the Super Admin lets manage profiles. Left out means no. */
  profileAccess?: boolean;
};

export type OrgNode = {
  id: string;
  type: UnitType;
  departmentKind: DepartmentKind | null;
  parentId: string | null;
  isActive: boolean;
  /** ADR 0106: matches a service line to the sheet's categories. */
  name?: string;
};

export type OrgTree = ReadonlyMap<string, OrgNode>;

export type ProjectRef = {
  teamId: string | null;
  /** The sales team of the project's profile (ADR 0025); null when the profile has no team or is not linked. */
  salesTeamId: string | null;
  salesPersonId: string | null;
  /** Current assignees only; ended assignments are not listed. */
  assigneeIds: string[];
  /** ADR 0048: set by the Project module when the project has no profile or its profile has no sales team. */
  noSalesTeam?: boolean;
  /**
   * T-334 / ADR 0071 §6: who holds the project's profile now (open ProfileHold), read from the database on this
   * request. A plain member of the profile's Sales team sees the project only when listed; left out, it fails closed.
   */
  holderIds?: string[];
  /** ADR 0142: the project's extra Operation teams; each counts as `teamId` does. Left out: none. */
  extraTeamIds?: string[];
};

export type IssueRef = {
  teamId: string | null;
  serviceLineId: string | null;
  project: ProjectRef | null;
};

export type ConversationRef = {
  type: ConversationType;
  /** Current members only. `addedById` is set for people added by hand (ADR 0032); the project sync leaves it empty. */
  members: { userId: string; role: ChatRole; addedById?: string | null }[];
};

export type MessageRef = { senderId: string };
