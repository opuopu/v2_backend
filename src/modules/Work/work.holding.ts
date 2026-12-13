import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { workScope, type WorkScope } from './work.access';

// T-280 / ADR 0060 §5.3: who holds a Sales profile now, for the "Held by" mark on search results and the held-by
// line on an open project. Read from the database on every call.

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

/** T-334 / ADR 0071 §6: the error code the frontend reads to show "Held by X — take the profile to open". */
export const PROFILE_NOT_HELD = 'PROFILE_NOT_HELD';

/**
 * T-334 / ADR 0071 §6: why a project the person could not open is refused. When it sits on a profile of a Sales team
 * the person reaches only as a member (so it failed only because they do not hold the profile now), a 403 naming
 * the holder; otherwise null and the caller answers "not found". Call only after the access query found nothing.
 */
export const notHeldError = async (scope: WorkScope, projectId: string): Promise<AppError | null> => {
  if (scope.all || scope.salesMemberTeams.size === 0 || !/^[0-9a-f-]{36}$/i.test(projectId)) return null;
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { profile: { select: { id: true, name: true, salesTeamId: true } } } });
  const profile = p?.profile;
  if (!profile?.salesTeamId || !scope.salesMemberTeams.has(profile.salesTeamId)) return null;
  const holder = (await holdersOf([profile.id])).get(profile.id) ?? null;
  const message = holder ? `Held by ${holder.name} — take the profile to open.` : `${profile.name} is free — take the profile to open.`;
  return new AppError(403, message, '', PROFILE_NOT_HELD);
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
