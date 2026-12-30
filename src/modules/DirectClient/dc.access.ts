import type { Prisma } from '../../../generated/prisma/client';
import { linksOf, type DcLinkRows } from './dc.links';
import type { DcRoles } from './dc.roles';

// ADR 0140 §3 (dc_access) and §5: what a person may do in Direct Clients, and which clients the Clients page shows.

export type DcAccessFlags = { useChats: boolean; manageClients: boolean; automation: boolean };
export type DcAccessRow = DcAccessFlags | null | undefined;

const NONE: DcAccessFlags = { useChats: false, manageClients: false, automation: false };
const ALL: DcAccessFlags = { useChats: true, manageClients: true, automation: true };

/**
 * The role default when the person has no dc_access row. Sales Leaders use chats and manage clients; Ops Managers,
 * Team Leaders and Ops members use chats; Sales members, BDT and Viewers get nothing; automation for nobody.
 */
export const defaultDcAccess = (roles: DcRoles): DcAccessFlags => {
  if (!roles.live) return { ...NONE };
  if (roles.superAdmin) return { ...ALL };
  return {
    useChats: roles.isSalesLeader || roles.isOpsManager || roles.isTeamLeader || roles.opsMemberTeams.length > 0,
    manageClients: roles.isSalesLeader,
    automation: false,
  };
};

/** The Super Admin always has everything (and has no row). Otherwise a saved row wins over the default. */
export const effectiveDcAccess = (roles: DcRoles, row: DcAccessRow): DcAccessFlags => {
  if (!roles.live) return { ...NONE };
  if (roles.superAdmin) return { ...ALL };
  if (row) return { useChats: row.useChats, manageClients: row.manageClients, automation: row.automation };
  return defaultDcAccess(roles);
};

export const hasAnyDcAccess = (a: DcAccessFlags): boolean => a.useChats || a.manageClients || a.automation;

/** Reads the person's row (or none) and returns the effective access. */
export const loadDcAccess = async (db: Pick<Prisma.TransactionClient, 'dcAccess'>, roles: DcRoles): Promise<DcAccessFlags> => {
  if (!roles.live) return { ...NONE };
  if (roles.superAdmin) return { ...ALL };
  const row = await db.dcAccess.findUnique({ where: { userId: roles.userId }, select: { useChats: true, manageClients: true, automation: true } });
  return effectiveDcAccess(roles, row);
};

/**
 * Whether a person who is not the viewer gets `useChats` (used when adding people to a chat). Everyone added
 * automatically is an Ops Manager, Team Leader or Sales Leader, whose default is on, so only a row turns it off.
 * The Super Admin is never a member row; a Viewer needs a row that turns it on.
 */
export const memberUsesChats = (u: { systemRole: string }, row: DcAccessRow): boolean => {
  if (u.systemRole === 'SUPER_ADMIN') return false;
  if (row) return row.useChats;
  return u.systemRole !== 'VIEWER';
};

export type DcClientScopeRef = DcLinkRows & { createdById: string | null; status: string };

/**
 * ADR 0140 §5, the Clients page: the Super Admin sees all. A Sales Leader sees clients of their Sales teams, the ones
 * they created and UNASSIGNED clients. An Ops Manager sees clients they manage or whose team is under their line.
 */
export const canSeeDcClient = (roles: DcRoles, c: DcClientScopeRef): boolean => {
  if (!roles.live) return false;
  if (roles.superAdmin) return true;
  // ADR 0144: every chosen manager and team counts, not only the first.
  const l = linksOf(c);
  if (roles.isSalesLeader) {
    if (l.salesTeams.some((t) => roles.salesLeaderTeams.includes(t))) return true;
    if (c.createdById === roles.userId || c.status === 'UNASSIGNED') return true;
  }
  if (roles.isOpsManager) {
    if (l.managers.includes(roles.userId)) return true;
    if (l.opsTeams.some((t) => roles.opsManagedTeams.includes(t))) return true;
  }
  return false;
};

/** The same rule as `canSeeDcClient`, as a Prisma filter. */
export const dcClientScopeWhere = (roles: DcRoles): Prisma.DirectClientWhereInput => {
  if (!roles.live) return { id: { in: [] } };
  if (roles.superAdmin) return {};
  const or: Prisma.DirectClientWhereInput[] = [];
  if (roles.isSalesLeader) {
    or.push(
      { salesTeamId: { in: roles.salesLeaderTeams } },
      { salesTeamLinks: { some: { teamId: { in: roles.salesLeaderTeams } } } },
      { createdById: roles.userId },
      { status: 'UNASSIGNED' },
    );
  }
  if (roles.isOpsManager) {
    or.push(
      { opsManagerId: roles.userId },
      { opsManagerLinks: { some: { userId: roles.userId } } },
      { teamId: { in: roles.opsManagedTeams } },
      { teamLinks: { some: { teamId: { in: roles.opsManagedTeams } } } },
    );
  }
  return or.length ? { OR: or } : { id: { in: [] } };
};

/** ADR 0140 §5, Chats: everyone but the Super Admin sees only chats they are an active member of, with useChats on. */
export const dcChatScopeWhere = (roles: DcRoles, access: DcAccessFlags): Prisma.DirectClientWhereInput => {
  if (!roles.live) return { id: { in: [] } };
  if (roles.superAdmin) return {};
  if (!access.useChats) return { id: { in: [] } };
  return { members: { some: { userId: roles.userId, leftAt: null } } };
};
