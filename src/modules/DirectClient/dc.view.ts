import type { Prisma } from '../../../generated/prisma/client';
import type { DcAccessFlags } from './dc.access';
import { canSeeDcClient } from './dc.access';
import { dcClientLinksInclude, linksOf } from './dc.links';
import { maskNumber } from './dc.phone';
import type { DcRoles } from './dc.roles';

// ADR 0140 §5: the single serializer. Name and number go only to the Super Admin, Ops Managers and Sales Leaders.
// Every response, realtime event, notification payload, duplicate label, search and audit row goes through here.

export type DcStatus = 'UNASSIGNED' | 'ACTIVE' | 'ARCHIVED';
export type DcReachability = 'UNKNOWN' | 'WAITING' | 'DELIVERED' | 'VERIFIED' | 'UNREACHABLE';
export type DcBadge = 'ARCHIVED' | 'OPTED_OUT' | 'NOT_REACHABLE' | 'UNASSIGNED' | 'NEEDS_OPS_MANAGER' | 'NEEDS_TEAM' | 'WINDOW_CLOSED' | 'ACTIVE';
export type Ref = { id: string; name: string } | null;

export type DcClientRow = {
  id: string;
  name: string | null;
  whatsappNumber: string | null;
  maskedNumber: string | null;
  clientLabel: string;
  projectName: string | null;
  opsManager: Ref;
  team: Ref;
  salesTeam: Ref;
  status: DcStatus;
  badge: DcBadge;
  reachability: DcReachability;
  optedOut: boolean;
  lastMessageAt: string | null;
  windowClosesAt: string | null;
};

export type DcClientDetail = DcClientRow & {
  countryCode: string | null;
  createdBy: (NonNullable<Ref> & { team?: string | null }) | null;
  createdAt: string;
  can: { editFields: boolean; archive: boolean; people: boolean; chat: boolean };
};

export type DcViewer = {
  roles: DcRoles;
  access: DcAccessFlags;
};

/** The client row with what the serializer reads. `viewerIsMember`: the viewer has an active dc_members row here. */
export type DcClientInput = {
  id: string;
  name: string;
  whatsappNumber: string;
  countryCode: string | null;
  projectName: string | null;
  opsManagerId: string | null;
  teamId: string | null;
  salesTeamId: string | null;
  createdById: string | null;
  status: DcStatus;
  reachability: DcReachability;
  optedOut: boolean;
  lastClientMessageAt: Date | null;
  lastMessageAt: Date | null;
  createdAt: Date;
  opsManager?: { id: string; fullName: string } | null;
  team?: { id: string; name: string } | null;
  salesTeam?: { id: string; name: string } | null;
  createdBy?: { id: string; fullName: string; team?: string | null } | null;
  viewerIsMember?: boolean;
  /** ADR 0144: every chosen manager and team (from `dcClientLinksInclude`). */
  opsManagerLinks?: { userId: string }[];
  teamLinks?: { teamId: string }[];
  salesTeamLinks?: { teamId: string }[];
};

/** Prisma `include` that gives everything `dcClientView` needs (add the viewer's membership with `viewerMemberSelect`). */
export const dcClientInclude = {
  opsManager: { select: { id: true, fullName: true } },
  team: { select: { id: true, name: true } },
  salesTeam: { select: { id: true, name: true } },
  createdBy: { select: { id: true, fullName: true } },
  ...dcClientLinksInclude,
} satisfies Prisma.DirectClientInclude;

export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const HIDDEN_LABEL = 'Client';

export const windowClosesAt = (c: Pick<DcClientInput, 'lastClientMessageAt'>): Date | null =>
  c.lastClientMessageAt ? new Date(c.lastClientMessageAt.getTime() + WINDOW_MS) : null;

export const windowOpen = (c: Pick<DcClientInput, 'lastClientMessageAt'>, now: Date = new Date()): boolean => {
  const closes = windowClosesAt(c);
  return !!closes && now.getTime() < closes.getTime();
};

/** The first status that applies, in the contract's order of priority. */
export const dcBadge = (c: Pick<DcClientInput, 'status' | 'optedOut' | 'reachability' | 'opsManagerId' | 'teamId' | 'lastClientMessageAt'>, now: Date = new Date()): DcBadge => {
  if (c.status === 'ARCHIVED') return 'ARCHIVED';
  if (c.optedOut) return 'OPTED_OUT';
  if (c.reachability === 'UNREACHABLE') return 'NOT_REACHABLE';
  if (c.status === 'UNASSIGNED') return 'UNASSIGNED';
  if (!c.opsManagerId) return 'NEEDS_OPS_MANAGER';
  if (!c.teamId) return 'NEEDS_TEAM';
  if (!windowOpen(c, now)) return 'WINDOW_CLOSED';
  return 'ACTIVE';
};

/** The client name, or "Client" for a viewer who may not see names. */
export const dcClientLabel = (roles: Pick<DcRoles, 'maySeeNames'>, c: { name: string }): string => (roles.maySeeNames ? c.name : HIDDEN_LABEL);

/** Placeholder names the server fills with the client's name (ADR 0140 §4/§5). */
export const DC_NAME_VAR = /^(name|client_?name|customer_?name|first_?name)$/i;

/** The values a TEMPLATE message's templateVars hold under a name placeholder. */
const templateNameValues = (vars: unknown): string[] =>
  vars && typeof vars === 'object' && !Array.isArray(vars)
    ? Object.entries(vars as Record<string, unknown>)
        .filter(([k, v]) => DC_NAME_VAR.test(k) && typeof v === 'string')
        .map(([, v]) => v as string)
    : [];

/**
 * Our template messages carry the client's name ("Hello Nusrat, …"), so hidden roles get it replaced.
 * Other message text is what a person typed and is shown as written.
 */
export const dcSafeBody = (roles: Pick<DcRoles, 'maySeeNames'>, kind: string, body: string | null, name: string, templateVars?: unknown): string | null => {
  if (roles.maySeeNames || kind !== 'TEMPLATE' || !body) return body;
  // The name filled in at send time is kept in templateVars; the client may have been renamed since.
  const names = [name, ...templateNameValues(templateVars)].map((n) => n.trim()).filter(Boolean);
  const words = names.flatMap((full) => [full, ...full.split(/\s+/).filter((p) => p.length >= 3)]);
  // Longest first, so a full name is replaced before one of its words.
  const parts = [...new Set(words)].sort((a, b) => b.length - a.length);
  return parts.reduce((text, part) => {
    const safe = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${safe}(?![\\p{L}\\p{N}])`, 'giu'), HIDDEN_LABEL);
  }, body);
};

/** Search: hidden roles match the project name only. */
export const dcSearchWhere = (roles: Pick<DcRoles, 'maySeeNames'>, search: string | undefined | null): Prisma.DirectClientWhereInput => {
  const q = (search ?? '').trim();
  if (!q) return {};
  const digits = q.replace(/\D/g, '');
  if (!roles.maySeeNames) return { projectName: { contains: q, mode: 'insensitive' } };
  return {
    OR: [
      { name: { contains: q, mode: 'insensitive' } },
      { projectName: { contains: q, mode: 'insensitive' } },
      ...(digits.length >= 3 ? [{ whatsappNumber: { contains: digits } }] : []),
    ],
  };
};

const ref = (r: { id: string; name: string } | null | undefined): Ref => (r ? { id: r.id, name: r.name } : null);

/** What the viewer may do on this client (the People panel checks each field again). */
export const dcClientCan = (viewer: DcViewer, c: DcClientInput): DcClientDetail['can'] => {
  const { roles, access } = viewer;
  const writer = roles.writer;
  const sa = roles.superAdmin;
  const salesManages = roles.isSalesLeader && access.manageClients && canSeeDcClient({ ...roles, isOpsManager: false }, c);
  const l = linksOf(c);
  const opsManages = roles.isOpsManager && (l.managers.includes(roles.userId) || l.opsTeams.some((t) => roles.opsManagedTeams.includes(t)));
  const leadsTeam = l.opsTeams.some((t) => roles.ledTeams.includes(t));
  return {
    editFields: writer && (sa || salesManages),
    archive: writer && sa,
    people: writer && (sa || salesManages || opsManages || leadsTeam),
    chat: sa || (access.useChats && c.viewerIsMember === true),
  };
};

export function dcClientView(viewer: DcViewer, c: DcClientInput, opts?: { detail?: false; now?: Date }): DcClientRow;
export function dcClientView(viewer: DcViewer, c: DcClientInput, opts: { detail: true; now?: Date }): DcClientDetail;
export function dcClientView(viewer: DcViewer, c: DcClientInput, opts: { detail?: boolean; now?: Date } = {}): DcClientRow | DcClientDetail {
  const show = viewer.roles.maySeeNames;
  const closes = windowClosesAt(c);
  const row: DcClientRow = {
    id: c.id,
    name: show ? c.name : null,
    whatsappNumber: show ? c.whatsappNumber : null,
    maskedNumber: show ? maskNumber(c.whatsappNumber) : null,
    clientLabel: show ? c.name : HIDDEN_LABEL,
    projectName: c.projectName,
    opsManager: c.opsManager ? { id: c.opsManager.id, name: c.opsManager.fullName } : null,
    team: ref(c.team),
    salesTeam: ref(c.salesTeam),
    status: c.status,
    badge: dcBadge(c, opts.now),
    reachability: c.reachability,
    optedOut: c.optedOut,
    lastMessageAt: c.lastMessageAt ? c.lastMessageAt.toISOString() : null,
    windowClosesAt: closes ? closes.toISOString() : null,
  };
  if (!opts.detail) return row;
  return {
    ...row,
    countryCode: show ? c.countryCode : null,
    createdBy: c.createdBy ? { id: c.createdBy.id, name: c.createdBy.fullName, team: c.createdBy.team ?? null } : null,
    createdAt: c.createdAt.toISOString(),
    can: dcClientCan(viewer, c),
  };
}
