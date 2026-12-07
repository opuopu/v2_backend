import { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canChangeProfile,
  canEditTeamProfiles,
  canManageUnassignedProfiles,
  isSuperAdmin,
  salesManagerTeamIds,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { decodeCursor, encodeCursor } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import type { ManageQuery, LogQuery } from './profile.validation';

// ADR 0048: the Profiles page list and the profile log.

const FORBIDDEN = 'You are not allowed to do this';

/** Teams whose profiles this person manages on the Profiles page; null means every team (Super Admin). */
const manageScope = (actor: Actor, tree: OrgTree): string[] | null => {
  if (!canManageUnassignedProfiles(actor, tree)) throw new AppError(403, FORBIDDEN);
  return isSuperAdmin(actor) ? null : salesManagerTeamIds(actor, tree);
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
  updateCount: number;
  createdAt: Date;
  updatedAt: Date;
  canDelete: boolean;
};

/** Profiles of the person's teams plus the unassigned ones, newest first, 50 a page. */
export const listManagedProfiles = async (actor: Actor, tree: OrgTree, q: ManageQuery) => {
  const teams = manageScope(actor, tree);
  if (q.teamId && teams !== null && !teams.includes(q.teamId)) return { data: [] as ManagedProfile[], nextCursor: null };
  const where: Prisma.ProfileWhereInput = {
    AND: [
      teams === null ? {} : { OR: [{ salesTeamId: null }, { salesTeamId: { in: teams } }] },
      q.teamId ? { salesTeamId: q.teamId } : {},
      q.unassigned ? { salesTeamId: null } : {},
      q.noProjects ? { projects: { none: {} } } : {},
      q.q ? { names: { some: { name: { contains: q.q, mode: 'insensitive' } } } } : {},
      afterCreated(q.cursor),
    ],
  };
  const rows = await prisma.profile.findMany({
    where,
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
    },
  });
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > q.limit && last ? encodeCursor({ p: 0, t: last.createdAt.toISOString(), id: last.id }) : null;
  const data: ManagedProfile[] = page.map((r) => ({
    id: r.id,
    name: r.name,
    aliases: r.names.filter((n) => n.key !== r.nameKey).map((n) => n.name),
    isActive: r.isActive,
    team: r.salesTeam,
    defaultOpsTeamId: r.defaultOpsTeamId,
    projectCount: r._count.projects,
    updateCount: r._count.updateEntries,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    canDelete: r._count.projects === 0 && r._count.updateEntries === 0 && canChangeProfile(actor, tree, r.salesTeamId),
  }));
  return { data, nextCursor };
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
 * Profile add, rename, remove, move and delete rows with the profile name, who and when, newest first.
 * With a team: that team's editors (the team's Lead too), rows that touch the team. Without: Super Admin sees all;
 * a Sales Manager sees rows for teams under them and for unassigned profiles.
 */
export const profileLog = async (actor: Actor, tree: OrgTree, q: LogQuery) => {
  let scope: Prisma.Sql;
  const touches = (ids: string[]) =>
    Prisma.sql`(a."meta"->>'teamId' = ANY(${ids}::text[]) OR a."meta"->>'fromTeamId' = ANY(${ids}::text[]) OR a."meta"->>'toTeamId' = ANY(${ids}::text[]))`;
  if (q.teamId) {
    if (!isSuperAdmin(actor) && !canEditTeamProfiles(actor, tree, q.teamId)) throw new AppError(403, FORBIDDEN);
    scope = touches([q.teamId]);
  } else {
    const teams = manageScope(actor, tree);
    scope =
      teams === null
        ? Prisma.sql`TRUE`
        : Prisma.sql`(${touches(teams.length ? teams : ['-'])} OR (coalesce(a."meta"->>'teamId', '') = '' AND coalesce(a."meta"->>'toTeamId', '') = ''))`;
  }
  const c = decodeCursor(q.cursor);
  if (c && !/^\d{1,18}$/.test(c.id)) throw new AppError(400, 'Invalid cursor');
  const after = c && c.t ? Prisma.sql`AND (a."createdAt", a."id") < (${new Date(c.t)}, ${BigInt(c.id)})` : Prisma.empty;

  const rows = await prisma.$queryRaw<LogRow[]>`
    SELECT a."id", a."action"::text AS "action", a."entityId", a."createdAt", u."fullName" AS "actorName",
      coalesce(a."meta"->>'name', a."changes"->'after'->>'name', a."changes"->'before'->>'name', p."name") AS "name",
      coalesce(a."meta"->>'fromName', CASE WHEN a."action" = 'UPDATE' THEN a."changes"->'before'->>'name' END) AS "fromName",
      coalesce(a."meta"->>'toName', CASE WHEN a."action" = 'UPDATE' THEN a."changes"->'after'->>'name' END) AS "toName",
      a."meta"->>'teamId' AS "teamId", a."meta"->>'fromTeamId' AS "fromTeamId", a."meta"->>'toTeamId' AS "toTeamId"
    FROM "audit_logs" a
    LEFT JOIN "users" u ON u."id" = a."actorId"
    LEFT JOIN "profiles" p ON p."id"::text = a."entityId"
    WHERE a."entity" = 'PROFILE' AND ${scope} ${after}
    ORDER BY a."createdAt" DESC, a."id" DESC
    LIMIT ${q.limit + 1}`;

  const page = rows.slice(0, q.limit);
  const teamIds = [...new Set(page.flatMap((r) => [r.teamId, r.fromTeamId, r.toTeamId]).filter((x): x is string => !!x))];
  const units = teamIds.length ? await prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true } }) : [];
  const teamName = (id: string | null) => (id ? (units.find((u) => u.id === id)?.name ?? null) : null);
  const last = page[page.length - 1];
  const nextCursor = rows.length > q.limit && last ? encodeCursor({ p: 0, t: last.createdAt.toISOString(), id: last.id.toString() }) : null;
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
  return { data, nextCursor };
};
