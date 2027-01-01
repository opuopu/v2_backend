import { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canEditTeamProfiles,
  canManageAllProfiles,
  canManageUnassignedProfiles,
  canMoveProfileFrom,
  canMoveTeamProfiles,
  canOpenProfilesPage,
  isSalesTeam,
  profileTeamIds,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { decodeCursor, encodeCursor } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import { profileLogCutoff } from './profile.logRetention';
import { profileSheet } from './profile.sheet';
import type { ManageQuery, LogQuery } from './profile.validation';

// ADR 0048: the Profiles page list and the profile log.

const FORBIDDEN = 'You are not allowed to do this';

/** Teams whose profiles this person manages on the Profiles page; null means every team (Super Admin and BDT, ADR 0098). */
const manageScope = (actor: Actor, tree: OrgTree): string[] | null => {
  if (!canOpenProfilesPage(actor, tree)) throw new AppError(403, FORBIDDEN);
  return profileTeamIds(actor, tree);
};

const afterCreated = (cursor: string | undefined) => {
  const c = decodeCursor(cursor);
  if (!c || !c.t) return {};
  const t = new Date(c.t);
  return { OR: [{ createdAt: { lt: t } }, { createdAt: t, id: { lt: c.id } }] };
};

export type ManagedProfile = {
  id: string;
  name: string;
  aliases: string[];
  isActive: boolean;
  team: { id: string; name: string } | null;
  /** T-305 / ADR 0060 Q3: where this profile's new orders go when Delivered By names no team. */
  defaultOpsTeamId: string | null;
  projectCount: number;
  /** ADR 0122: projects of this profile with status WIP. */
  wipCount: number;
  /** ADR 0122: who holds the profile now (the open hold), or null. */
  holder: { id: string; name: string } | null;
  updateCount: number;
  createdAt: Date;
  updatedAt: Date;
  canDelete: boolean;
  /** ADR 0098: may take it out of its team into another one. */
  canMove: boolean;
};

/** Profiles of the person's teams plus the unassigned ones, newest first, 50 a page. */
export const listManagedProfiles = async (actor: Actor, tree: OrgTree, q: ManageQuery) => {
  const teams = manageScope(actor, tree);
  // A Lead sees the own team only; unassigned profiles are offered by name in the Add box (profileOptions).
  const unassigned = canManageUnassignedProfiles(actor, tree);
  if (q.teamId && teams !== null && !teams.includes(q.teamId)) return { data: [] as ManagedProfile[], nextCursor: null, total: 0 };
  const where: Prisma.ProfileWhereInput = {
    AND: [
      // ADR 0122: a hidden profile (deleted while projects use it) leaves the list.
      { isActive: true },
      teams === null ? {} : { OR: [...(unassigned ? [{ salesTeamId: null }] : []), { salesTeamId: { in: teams } }] },
      q.teamId ? { salesTeamId: q.teamId } : {},
      q.unassigned ? { salesTeamId: null } : {},
      q.noProjects ? { projects: { none: {} } } : {},
      q.q ? { names: { some: { name: { contains: q.q, mode: 'insensitive' } } } } : {},
    ],
  };
  const total = q.page ? await prisma.profile.count({ where }) : null;
  const rows = await prisma.profile.findMany({
    where: q.page ? where : { AND: [where, afterCreated(q.cursor)] },
    skip: q.page ? (q.page - 1) * q.limit : 0,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: q.limit + 1,
    select: {
      id: true,
      name: true,
      nameKey: true,
      isActive: true,
      createdAt: true,
      updatedAt: true,
      salesTeamId: true,
      defaultOpsTeamId: true,
      salesTeam: { select: { id: true, name: true } },
      names: { select: { name: true, key: true }, orderBy: { createdAt: 'asc' } },
      _count: { select: { projects: true, updateEntries: true } },
      holds: { where: { endedAt: null }, orderBy: { startedAt: 'desc' }, take: 1, select: { user: { select: { id: true, fullName: true } } } },
    },
  });
  const page = rows.slice(0, q.limit);
  const wipRows = page.length
    ? await prisma.project.groupBy({ by: ['profileId'], where: { profileId: { in: page.map((r) => r.id) }, status: 'WIP' }, _count: { _all: true } })
    : [];
  const wip = new Map(wipRows.map((w) => [w.profileId as string, w._count._all]));
  const last = page[page.length - 1];
  const nextCursor = !q.page && rows.length > q.limit && last ? encodeCursor({ p: 0, t: last.createdAt.toISOString(), id: last.id }) : null;
  const data: ManagedProfile[] = page.map((r) => ({
    id: r.id,
    name: r.name,
    aliases: r.names.filter((n) => n.key !== r.nameKey).map((n) => n.name),
    isActive: r.isActive,
    team: r.salesTeam,
    defaultOpsTeamId: r.defaultOpsTeamId,
    projectCount: r._count.projects,
    wipCount: wip.get(r.id) ?? 0,
    holder: r.holds[0] ? { id: r.holds[0].user.id, name: r.holds[0].user.fullName } : null,
    updateCount: r._count.updateEntries,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    // ADR 0122: a used profile is hidden instead, so the button is there whenever the person may change it.
    canDelete: actor.systemRole === 'SUPER_ADMIN',
    canMove: r.salesTeamId === null ? unassigned : canMoveProfileFrom(actor, tree, r.salesTeamId),
  }));
  return { data, nextCursor, total };
};

export type ProfileOptions = {
  teams: { id: string; name: string }[];
  /** Teams a profile may be assigned or moved to; empty for a Lead. */
  moveTeams: { id: string; name: string }[];
  /** May add a profile with no team yet and see the unassigned ones in the list. */
  canAddWithoutTeam: boolean;
  canSetOpsTeam: boolean;
  /** ADR 0122: Upload CSV (Super Admin, or a BDT member with profile access). */
  canImport: boolean;
  /** Names the KAM sync found that no team has yet, most projects first. */
  unassigned: { id: string; name: string; projectCount: number }[];
  /** ADR 0102 §17: names in the current KAM sheet the portal has no profile for yet, most orders first. */
  newInSheet: { name: string; orderCount: number }[];
};

const MAX_OPTIONS = 500;

/** ADR 0098: what the Add box and the team menus offer this person. */
export const profileOptions = async (actor: Actor, tree: OrgTree): Promise<ProfileOptions> => {
  const ids = manageScope(actor, tree);
  const teams = [...tree.values()].filter((n) => isSalesTeam(tree, n.id) && (ids === null || ids.includes(n.id)));
  const [names, free, sheet, taken] = await Promise.all([
    teams.length
      ? prisma.orgUnit.findMany({ where: { id: { in: teams.map((t) => t.id) } }, select: { id: true, name: true }, orderBy: { name: 'asc' } })
      : [],
    prisma.profile.findMany({
      where: { salesTeamId: null, isActive: true },
      select: { id: true, name: true, _count: { select: { projects: true } } },
      orderBy: [{ projects: { _count: 'desc' } }, { name: 'asc' }],
      take: MAX_OPTIONS,
    }),
    profileSheet.saved(),
    prisma.profileName.findMany({ select: { key: true } }),
  ]);
  const known = new Set(taken.map((r) => r.key));
  return {
    teams: names,
    moveTeams: names.filter((t) => canMoveTeamProfiles(actor, tree, t.id)),
    canAddWithoutTeam: canManageUnassignedProfiles(actor, tree),
    canSetOpsTeam: canManageUnassignedProfiles(actor, tree),
    canImport: canManageAllProfiles(actor, tree),
    unassigned: free.map((p) => ({ id: p.id, name: p.name, projectCount: p._count.projects })),
    newInSheet: [...sheet]
      .filter(([key]) => !known.has(key))
      .map(([, f]) => ({ name: f.name, orderCount: f.orders }))
      .sort((a, b) => b.orderCount - a.orderCount || a.name.localeCompare(b.name))
      .slice(0, MAX_OPTIONS),
  };
};

type LogRow = {
  id: bigint;
  action: string;
  entityId: string;
  createdAt: Date;
  actorName: string | null;
  name: string | null;
  fromName: string | null;
  toName: string | null;
  teamId: string | null;
  fromTeamId: string | null;
  toTeamId: string | null;
};

/**
 * Profile add, rename, remove, move and delete rows of the last PROFILE_LOG_DAYS days with the profile name, who and when,
 * newest first, one numbered page.
 * With a team: that team's editors (the team's Lead too), rows that touch the team. Without: Super Admin sees all;
 * a Sales Manager sees rows for teams under them and for unassigned profiles.
 */
export const profileLog = async (actor: Actor, tree: OrgTree, q: LogQuery) => {
  let scope: Prisma.Sql;
  const touches = (ids: string[]) =>
    Prisma.sql`(a."meta"->>'teamId' = ANY(${ids}::text[]) OR a."meta"->>'fromTeamId' = ANY(${ids}::text[]) OR a."meta"->>'toTeamId' = ANY(${ids}::text[]))`;
  if (q.teamId) {
    if (!canManageAllProfiles(actor, tree) && !canEditTeamProfiles(actor, tree, q.teamId)) throw new AppError(403, FORBIDDEN);
    scope = touches([q.teamId]);
  } else {
    const teams = manageScope(actor, tree);
    scope =
      teams === null
        ? Prisma.sql`TRUE`
        : canManageUnassignedProfiles(actor, tree)
          ? Prisma.sql`(${touches(teams.length ? teams : ['-'])} OR (coalesce(a."meta"->>'teamId', '') = '' AND coalesce(a."meta"->>'toTeamId', '') = ''))`
          : touches(teams.length ? teams : ['-']);
  }
  // ADR 0148: only the last PROFILE_LOG_DAYS days; older rows are deleted each night (profile.logRetention.ts).
  const recent = Prisma.sql`a."createdAt" >= ${profileLogCutoff(new Date())}`;
  const where = Prisma.sql`WHERE a."entity" = 'PROFILE' AND ${recent} AND ${scope}`;
  const [[{ total }], page] = await prisma.$transaction([
    prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS "total" FROM "audit_logs" a ${where}`,
    prisma.$queryRaw<LogRow[]>`
    SELECT a."id", a."action"::text AS "action", a."entityId", a."createdAt", u."fullName" AS "actorName",
      coalesce(a."meta"->>'name', a."changes"->'after'->>'name', a."changes"->'before'->>'name', p."name") AS "name",
      coalesce(a."meta"->>'fromName', CASE WHEN a."action" = 'UPDATE' THEN a."changes"->'before'->>'name' END) AS "fromName",
      coalesce(a."meta"->>'toName', CASE WHEN a."action" = 'UPDATE' THEN a."changes"->'after'->>'name' END) AS "toName",
      a."meta"->>'teamId' AS "teamId", a."meta"->>'fromTeamId' AS "fromTeamId", a."meta"->>'toTeamId' AS "toTeamId"
    FROM "audit_logs" a
    LEFT JOIN "users" u ON u."id" = a."actorId"
    LEFT JOIN "profiles" p ON p."id"::text = a."entityId"
    ${where}
    ORDER BY a."createdAt" DESC, a."id" DESC
    LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
  ]);

  const teamIds = [...new Set(page.flatMap((r) => [r.teamId, r.fromTeamId, r.toTeamId]).filter((x): x is string => !!x))];
  const units = teamIds.length ? await prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true } }) : [];
  const teamName = (id: string | null) => (id ? (units.find((u) => u.id === id)?.name ?? null) : null);
  const data = page.map((r) => ({
    id: r.id.toString(),
    action: r.action,
    profileId: r.entityId,
    name: r.name,
    fromName: r.fromName,
    toName: r.toName,
    teamName: teamName(r.teamId),
    fromTeamName: teamName(r.fromTeamId),
    toTeamName: teamName(r.toTeamId),
    actorName: r.actorName,
    createdAt: r.createdAt,
  }));
  return { data, total };
};
