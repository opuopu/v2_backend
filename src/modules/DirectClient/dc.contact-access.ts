import type { Prisma } from '../../../generated/prisma/client';
import type { DcMemberReason } from './dc.membership';
import type { PanelRole } from './dc.panel.service';
import type { DcRoles } from './dc.roles';

// ADR 0145: who sees a client's contact details (name, number) in its chat.
// Super Admin, Ops Managers and Sales Leaders by role; anyone else only with a grant for that client while an active member.

type Db = Prisma.TransactionClient;
const uniq = (a: string[]) => [...new Set(a)];

export type ContactViewer = { roles: Pick<DcRoles, 'userId' | 'live' | 'superAdmin' | 'maySeeNames'> };
export type ContactClient = { id: string; grants?: { userId: string }[]; viewerIsMember?: boolean };

/** Sync check. `grants` are the client's grant rows (or just the viewer's); `viewerIsMember` = an active member row (leftAt null). */
export const seesContacts = (viewer: ContactViewer, client: ContactClient): boolean => {
  const r = viewer.roles;
  if (!r.live) return false;
  if (r.superAdmin || r.maySeeNames) return true;
  return client.viewerIsMember === true && !!client.grants?.some((g) => g.userId === r.userId);
};

/** Of these clients, the ones where the user holds a grant and is still an active member. */
export const loadContactGrantedClientIds = async (db: Pick<Db, 'dcContactAccess'>, userId: string, clientIds: string[]): Promise<Set<string>> => {
  const ids = uniq(clientIds);
  if (!ids.length) return new Set();
  const rows = await db.dcContactAccess.findMany({
    where: { userId, clientId: { in: ids }, client: { members: { some: { userId, leftAt: null } } } },
    select: { clientId: true },
  });
  return new Set(rows.map((r) => r.clientId));
};

// ---------------------------------------------------------------- eligibility

export type ContactMemberRow = { userId: string; reason: DcMemberReason };
export type ContactTeamPerson = { unitId: string; userId: string; position: string };
export type ContactPersonRoles = ContactViewer & { roles: Pick<DcRoles, 'isOpsManager' | 'isSalesLeader'> };

export type ContactCandidate = {
  userId: string;
  /** OPS / SALES = eligible for a grant; BY_ROLE = sees anyway. */
  kind: 'OPS' | 'SALES' | 'BY_ROLE';
  /** Chosen teams the person sits in (Operation for OPS, Sales for SALES). */
  teamIds: string[];
  leader: boolean;
  roleLabel: 'Super Admin' | 'Ops Manager' | 'Sales Leader' | null;
};

/**
 * Pure: the people of a chat for the contact-details list. Eligible = an active member who came from a chosen team
 * (Operation member or its Team Leader, or a Sales member). People from other teams are left out; people who see by role
 * are BY_ROLE. `opsPeople` / `salesPeople` are the members of the chosen teams; users missing from `viewers` or not live are skipped.
 */
export const contactCandidates = (args: {
  rows: ContactMemberRow[];
  opsPeople: ContactTeamPerson[];
  salesPeople: ContactTeamPerson[];
  viewers: Map<string, ContactPersonRoles>;
}): ContactCandidate[] => {
  const out: ContactCandidate[] = [];
  const teamsIn = (list: ContactTeamPerson[], u: string) => uniq(list.filter((m) => m.userId === u).map((m) => m.unitId));
  for (const row of args.rows) {
    const v = args.viewers.get(row.userId);
    if (!v || !v.roles.live) continue;
    if (v.roles.superAdmin || v.roles.maySeeNames) {
      const roleLabel = v.roles.superAdmin ? 'Super Admin' : v.roles.isOpsManager ? 'Ops Manager' : 'Sales Leader';
      out.push({ userId: row.userId, kind: 'BY_ROLE', teamIds: [], leader: false, roleLabel });
      continue;
    }
    if (row.reason === 'TEAM_MEMBER' || row.reason === 'TEAM_LEADER') {
      const teamIds = teamsIn(args.opsPeople, row.userId);
      const leader = row.reason === 'TEAM_LEADER';
      if (leader && !args.opsPeople.some((m) => m.userId === row.userId && m.position === 'HEAD')) continue;
      if (teamIds.length) out.push({ userId: row.userId, kind: 'OPS', teamIds, leader, roleLabel: null });
    } else if (row.reason === 'SALES_MEMBER') {
      const teamIds = teamsIn(args.salesPeople, row.userId);
      if (teamIds.length) out.push({ userId: row.userId, kind: 'SALES', teamIds, leader: false, roleLabel: null });
    }
  }
  return out;
};

/** "Member · Binary Bards", "Team Leader · Binary Bards", "Sales member · Sales Alpha", "Ops Manager", ... */
export const contactSub = (c: ContactCandidate, teamName: (id: string) => string): string => {
  if (c.kind === 'BY_ROLE') return c.roleLabel ?? '';
  const names = c.teamIds.map(teamName).filter(Boolean).join(', ');
  const label = c.kind === 'SALES' ? 'Sales member' : c.leader ? 'Team Leader' : 'Member';
  return names ? `${label} · ${names}` : label;
};

// ---------------------------------------------------------------- rights

export type ContactCan = 'any' | 'own' | 'none';
export type ContactRights = { can: ContactCan; may: (c: ContactCandidate) => boolean };

/**
 * Who may give or take the grant. Super Admin: any eligible person. Ops Manager (of this chat): Operation members and
 * Team Leaders whose chosen teams are all under their own lines. Sales Leader: members of their own Sales teams. Others: none.
 */
export const contactRightsOf = (role: PanelRole, roles: Pick<DcRoles, 'userId' | 'opsManagedTeams' | 'salesLeaderTeams'>): ContactRights => {
  const own = new Set(roles.opsManagedTeams);
  const ownSales = new Set(roles.salesLeaderTeams);
  const can: ContactCan = role === 'SUPER_ADMIN' ? 'any' : role === 'OPS_MANAGER' || role === 'SALES_LEADER' ? 'own' : 'none';
  const may = (c: ContactCandidate): boolean => {
    if (c.kind === 'BY_ROLE' || c.userId === roles.userId) return false;
    if (role === 'SUPER_ADMIN') return true;
    if (role === 'OPS_MANAGER') return c.kind === 'OPS' && c.teamIds.length > 0 && c.teamIds.every((t) => own.has(t));
    if (role === 'SALES_LEADER') return c.kind === 'SALES' && c.teamIds.some((t) => ownSales.has(t));
    return false;
  };
  return { can, may };
};

// ---------------------------------------------------------------- writes

export const CONTACT_GRANTED = 'CONTACT_ACCESS_GRANTED';
export const CONTACT_REVOKED = 'CONTACT_ACCESS_REVOKED';

/** Removes the grants of these people in these clients (every pair), with one audit row per removed grant. */
export const dropContactGrants = async (
  tx: Pick<Db, 'dcContactAccess' | 'dcAuditLog'>,
  where: { clientIds: string[]; userIds: string[] },
  actorId: string | null,
  by: string,
): Promise<number> => {
  if (!where.clientIds.length || !where.userIds.length) return 0;
  const rows = await tx.dcContactAccess.findMany({
    where: { clientId: { in: uniq(where.clientIds) }, userId: { in: uniq(where.userIds) } },
    select: { id: true, clientId: true, userId: true },
  });
  if (!rows.length) return 0;
  await tx.dcContactAccess.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  await tx.dcAuditLog.createMany({
    data: rows.map((r) => ({ clientId: r.clientId, actorId, action: CONTACT_REVOKED, changes: { userId: r.userId, by } })),
  });
  return rows.length;
};

/** Gives grants (existing ones are skipped), with one audit row per new grant. */
export const addContactGrants = async (tx: Pick<Db, 'dcContactAccess' | 'dcAuditLog'>, clientId: string, userIds: string[], actorId: string): Promise<void> => {
  const ids = uniq(userIds);
  if (!ids.length) return;
  await tx.dcContactAccess.createMany({ data: ids.map((userId) => ({ clientId, userId, grantedById: actorId })), skipDuplicates: true });
  await tx.dcAuditLog.createMany({ data: ids.map((userId) => ({ clientId, actorId, action: CONTACT_GRANTED, changes: { userId } })) });
};
