import type { Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { workScope, type WorkScope } from './work.access';

// T-280 / ADR 0060 §5.3: who holds a Sales profile now, for the "Held by" mark on search results and the held-by
// line on an open project. Read from the database on every call.

/**
 * ADR 0102 §8: the Sales profiles whose names the person may read: every one of a Sales team they lead or manage, and on
 * a member-only team the ones they hold now. Super Admin and Viewer are not narrowed.
 */
export const namedProfilesWhere = (scope: WorkScope): Prisma.ProfileWhereInput => {
  if (scope.all) return { salesTeamId: { in: [...scope.salesTeams] } };
  const member = [...scope.salesMemberTeams];
  return {
    OR: [
      { salesTeamId: { in: [...scope.salesTeams].filter((t) => !scope.salesMemberTeams.has(t)) } },
      ...(member.length && scope.userId ? [{ salesTeamId: { in: member }, holds: { some: { userId: scope.userId, endedAt: null } } }] : []),
    ],
  };
};

/** A Sales person who leads no Sales team. */
export const isPlainSales = (scope: WorkScope): boolean => !scope.all && scope.salesTeams.size > 0 && scope.salesMemberTeams.size === scope.salesTeams.size;

/** Said in place of a result on a profile the Sales member does not hold. It names neither the profile nor its holder. */
export const NOT_HELD_PLAIN = 'This client is on a profile you do not hold';

export const NOT_HELD_OPEN = 'This client is on a profile you do not hold. Find the profile in My shift to take it.';

export type Holder = { id: string; name: string };

/** The open hold of each profile, by profile id. Profiles nobody holds are absent. */
export const holdersOf = async (profileIds: readonly (string | null | undefined)[]): Promise<Map<string, Holder>> => {
  const ids = [...new Set(profileIds.filter((x): x is string => !!x))];
  if (ids.length === 0) return new Map();
  const rows = await prisma.profileHold.findMany({
    where: { profileId: { in: ids }, endedAt: null },
    select: { profileId: true, user: { select: { id: true, fullName: true } } },
  });
  return new Map(rows.map((r) => [r.profileId, { id: r.user.id, name: r.user.fullName }]));
};

/**
 * The held-by line of an open project, or null when the project has no Sales profile with a team. A Sales member
 * of the profile's team gets "Take over" when someone else holds it and "Take profile" when nobody does; the
 * shift, allow list and rate limit are still checked by the hold endpoints themselves.
 */
export const holdingOf = async (actor: Actor, scope: WorkScope, projectId: string) => {
  const p = await prisma.project.findUnique({
    where: { id: projectId },
    select: { profile: { select: { id: true, name: true, salesTeamId: true } } },
  });
  const profile = p?.profile;
  if (!profile?.salesTeamId) return null;
  const holder = (await holdersOf([profile.id])).get(profile.id) ?? null;
  const member = isWriter(actor) && scope.salesMemberTeams.has(profile.salesTeamId);
  const mine = holder?.id === actor.id;
  return {
    profileId: profile.id,
    profileName: profile.name,
    holder,
    youHold: mine,
    canTakeOver: member && !!holder && !mine,
    canTakeProfile: member && !holder,
  };
};

/** T-334 / ADR 0071 §6: the error code the frontend reads to show NOT_HELD_OPEN in place of an error. */
export const PROFILE_NOT_HELD = 'PROFILE_NOT_HELD';

/**
 * T-334 / ADR 0071 §6: why a project the person could not open is refused. When it sits on a profile of a Sales team
 * the person reaches only as a member (so it failed only because they do not hold the profile now), a 403 that names
 * neither the profile nor its holder (ADR 0102 §8); otherwise null and the caller answers "not found". Call only after the access query found nothing.
 */
export const notHeldError = async (scope: WorkScope, projectId: string): Promise<AppError | null> => {
  if (scope.all || scope.salesMemberTeams.size === 0 || !/^[0-9a-f-]{36}$/i.test(projectId)) return null;
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { profile: { select: { salesTeamId: true } } } });
  const salesTeamId = p?.profile?.salesTeamId;
  if (!salesTeamId || !scope.salesMemberTeams.has(salesTeamId)) return null;
  return new AppError(403, NOT_HELD_OPEN, '', PROFILE_NOT_HELD);
};

/** For lookups that answer "not found" when the project cannot be opened: keep the not-held 403, map the rest. */
export const keepNotHeld =
  (notFound: string) =>
  (e: unknown): never => {
    if (e instanceof AppError && e.code === PROFILE_NOT_HELD) throw e;
    throw new AppError(404, notFound);
  };

/** The same for modules on the `canSeeProject` rule (Projects, Issues, AI, meeting recordings): 403 when not held, else 404. */
export const deniedProject = async (actor: Actor, tree: OrgTree, projectId: string | null | undefined, notFound: string): Promise<AppError> =>
  (projectId ? await notHeldError(workScope(actor, tree), projectId) : null) ?? new AppError(404, notFound);
