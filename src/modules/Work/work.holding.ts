import { isWriter } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import type { WorkScope } from './work.access';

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
