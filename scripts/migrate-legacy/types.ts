// What the script reads from MongoDB. Only the fields it needs: nickname, phone, addresses,
// birth date and photo are never read, so they cannot leak into logs, files or PostgreSQL.

export type LegacyUser = {
  _id: string;
  employeeId: string;
  fullName: string;
  email: string;
  passwordHash: string | null; // never logged
  emailVerified: Date | null;
  accountStatus: 'PENDING' | 'ACTIVE' | 'DEACTIVE' | string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'OPERATION_MEMBER' | 'SALES_MEMBER' | string;
  designationId: string | null;
  serviceId: string | null;
  departmentId: string | null;
};

export type LegacyDepartment = { _id: string; name: string };
export type LegacyService = { _id: string; name: string; departmentId: string | null; serviceManagerId: string | null };
export type LegacyTeam = { _id: string; name: string; serviceId: string | null; departmentId: string | null };
export type LegacyUserTeam = { _id: string; userId: string; teamId: string; responsibility: 'Leader' | 'Coleader' | 'Member' | string };
export type LegacyDesignation = { _id: string; name: string };
export type LegacyPermission = {
  _id: string;
  userId: string | null;
  name: 'UPDATE_SHEET' | 'ISSUE_SHEET' | string;
  isIssueUpdatAllowed: boolean;
  isIssueCreateAllowed: boolean;
  isMessageCreateAllowed: boolean;
  isMessageTLCheckAllowed: boolean;
  isMessageDoneByAllowed: boolean;
};
export type LegacyProfile = { _id: string; name: string };

export type LegacyData = {
  users: LegacyUser[];
  departments: LegacyDepartment[];
  services: LegacyService[];
  teams: LegacyTeam[];
  userTeams: LegacyUserTeam[];
  designations: LegacyDesignation[];
  permissions: LegacyPermission[];
  profiles: LegacyProfile[];
};

export type Position = 'HEAD' | 'DEPUTY' | 'MEMBER';
export type ToolPermission =
  | 'UPDATE_SHEET_CREATE'
  | 'UPDATE_SHEET_TL_CHECK'
  | 'UPDATE_SHEET_DONE'
  | 'ISSUE_CREATE'
  | 'ISSUE_UPDATE';

/** A unit to create. `parent` is a legacy key (`dept:<kind>` or `svc:<id>`), resolved when applying. */
export type PlannedUnit = {
  key: string; // `svc:<legacyId>` or `team:<legacyId>`
  legacyId: string;
  name: string;
  type: 'SERVICE_LINE' | 'TEAM';
  parent: string;
};

export type PlannedUser = {
  legacyId: string;
  employeeId: string;
  fullName: string;
  email: string;
  passwordHash: string | null;
  emailVerified: Date | null;
  systemRole: 'SUPER_ADMIN' | 'VIEWER' | 'USER';
  accountStatus: 'INVITED' | 'ACTIVE' | 'BLOCKED';
  designationName: string | null;
};

export type PlannedMembership = { userLegacyId: string; unitKey: string; position: Position };
export type PlannedPermission = { userLegacyId: string; permission: ToolPermission };

export type ReviewItem = { legacyId: string; employeeId: string; fullName: string; email: string; reason: string };

export type Plan = {
  designations: { name: string; legacyId: string; mergedLegacyIds: string[] }[];
  units: PlannedUnit[];
  users: PlannedUser[];
  memberships: PlannedMembership[];
  permissions: PlannedPermission[];
  profiles: { legacyId: string; name: string }[];
  /** ADMIN users waiting for a human decision. Written to a file, never inserted. */
  adminReview: ReviewItem[];
  /** Things that were skipped or adjusted, with no secrets in them. */
  warnings: string[];
};

export type PlanOptions = {
  /** `review` (default) keeps ADMINs out; `viewer` imports them as Viewers after a human decided. */
  admins?: 'review' | 'viewer';
};
