import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { departmentKindOf } from '../../authz/rules';
import type { Actor, OrgTree, Position } from '../../authz/types';
import AppError from '../../errors/AppError';
import { canSeeDcClient, effectiveDcAccess, loadDcAccess, type DcAccessFlags } from './dc.access';
import { linksOf, type DcLinkRows } from './dc.links';
import { dcRoles } from './dc.roles';
import type { DcClientInput, DcViewer } from './dc.view';

// Who the caller is in Direct Clients, and the same for other people (realtime payloads, notifications, resync).

export const NOT_FOUND = 'Client not found';
export const FORBIDDEN = 'You are not allowed to do this';

export type DcCtx = DcViewer & { actor: Actor; tree: OrgTree };

export const dcContext = async (db: Pick<Prisma.TransactionClient, 'dcAccess'>, actor: Actor, tree: OrgTree): Promise<DcCtx> => {
  const roles = dcRoles(actor, tree);
  const access = await loadDcAccess(db, roles);
  return { actor, tree, roles, access };
};

/** ADR 0140 §13: the Clients page is for the Super Admin, Sales Leaders and Ops Managers. */
export const seesClientsPage = (v: DcViewer): boolean => v.roles.live && (v.roles.superAdmin || v.roles.isSalesLeader || v.roles.isOpsManager);

export const requireClientsPage = (v: DcViewer): void => {
  if (!seesClientsPage(v)) throw new AppError(403, FORBIDDEN);
};

/** Adding and editing clients: the Clients page plus `manageClients` (the Super Admin always has it). */
export const mayManageClients = (v: DcViewer): boolean => v.roles.writer && seesClientsPage(v) && v.access.manageClients;

/** A Sales Leader who manages clients and sees this one as a Sales Leader. */
export const salesManages = (v: DcViewer, c: Pick<DcClientInput, 'opsManagerId' | 'teamId' | 'salesTeamId' | 'createdById' | 'status'>): boolean =>
  v.roles.isSalesLeader && v.access.manageClients && canSeeDcClient({ ...v.roles, isOpsManager: false }, c);

/** An Ops Manager of this client: they manage it, or its team is under their line. */
export const opsManages = (v: DcViewer, c: DcLinkRows): boolean => {
  if (!v.roles.isOpsManager) return false;
  const l = linksOf(c);
  return l.managers.includes(v.roles.userId) || l.opsTeams.some((t) => v.roles.opsManagedTeams.includes(t));
};

const viewerUserSelect = {
  id: true,
  systemRole: true,
  accountStatus: true,
  deletedAt: true,
  memberships: { select: { unitId: true, position: true } },
  dcAccess: { select: { useChats: true, manageClients: true, automation: true } },
} as const;

type ViewerUser = {
  id: string;
  systemRole: Actor['systemRole'];
  accountStatus: Actor['accountStatus'];
  deletedAt: Date | null;
  memberships: { unitId: string; position: Position }[];
  dcAccess: DcAccessFlags | null;
};

const toViewer = (u: ViewerUser, tree: OrgTree): DcViewer => {
  const actor: Actor = {
    id: u.id,
    systemRole: u.systemRole,
    accountStatus: u.accountStatus,
    deleted: u.deletedAt !== null,
    memberships: u.memberships,
    toolPermissions: [],
    isComplaintManager: false,
  };
  const roles = dcRoles(actor, tree);
  return { roles, access: effectiveDcAccess(roles, u.dcAccess) };
};

/** Viewers for other people, keyed by user id. Unknown ids are left out. */
export const loadDcViewers = async (db: Pick<Prisma.TransactionClient, 'user'>, userIds: string[], tree?: OrgTree): Promise<Map<string, DcViewer>> => {
  const ids = [...new Set(userIds)];
  if (!ids.length) return new Map();
  const t = tree ?? (await getOrgTree());
  const users = (await db.user.findMany({ where: { id: { in: ids } }, select: viewerUserSelect })) as ViewerUser[];
  return new Map(users.map((u) => [u.id, toViewer(u, t)]));
};

/** Active Super Admins (they see every chat without a member row). */
export const superAdminIds = async (db: Pick<Prisma.TransactionClient, 'user'>): Promise<string[]> =>
  (await db.user.findMany({ where: { systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null }, select: { id: true } })).map((u) => u.id);

/** Heads of an Operation service line: the only people listed as a client's Ops Manager. */
export const opsLineHeadIds = (tree: OrgTree): string[] =>
  [...tree.values()].filter((n) => n.type === 'SERVICE_LINE' && n.isActive && departmentKindOf(tree, n.id) === 'OPERATION').map((n) => n.id);

export const unitsOfKind = (tree: OrgTree, kind: 'OPERATION' | 'SALES', type: 'TEAM' | 'SERVICE_LINE' = 'TEAM'): string[] =>
  [...tree.values()].filter((n) => n.type === type && n.isActive && departmentKindOf(tree, n.id) === kind).map((n) => n.id);

/** Active teams under any of these lines. */
export const teamsUnderLines = (tree: OrgTree, lineIds: string[]): string[] => {
  const set = new Set(lineIds);
  return [...tree.values()].filter((n) => n.type === 'TEAM' && n.isActive && n.parentId !== null && set.has(n.parentId)).map((n) => n.id);
};

/** Service lines this person is Head of (Operation only). */
export const linesHeadedBy = async (db: Pick<Prisma.TransactionClient, 'membership'>, tree: OrgTree, userId: string): Promise<string[]> => {
  const lines = new Set(opsLineHeadIds(tree));
  const rows = await db.membership.findMany({ where: { userId, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { unitId: true } });
  return rows.map((r) => r.unitId).filter((u) => lines.has(u));
};
