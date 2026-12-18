import AppError from '../../errors/AppError';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import type { RateLimiter } from '../../lib/rateLimiter';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { holdableProfiles, openHolds, requireHolder } from './shiftSession.service';

// ADR 0102 §8: a Sales member has no list of profiles. They type at least 5 letters of a name (or an old name) and get
// the few profiles they may take that match. Few results and two limits per person keep the list from being harvested.

export type ProfileHit = { id: string; name: string; state: 'FREE' | 'MINE' | 'TAKEN' };

export const SEARCH_MAX_HITS = 5;
export const SEARCH_MINUTE_LIMIT = { max: 20, windowMs: 60_000 } as const;
export const SEARCH_HOUR_LIMIT = { max: 120, windowMs: 60 * 60_000 } as const;
export const profileSearchRateLimitStore = newSharedRateLimitStore();
const limiters: RateLimiter[] = [
  createSharedRateLimiter(profileSearchRateLimitStore, 'profile-search-minute', SEARCH_MINUTE_LIMIT),
  createSharedRateLimiter(profileSearchRateLimitStore, 'profile-search-hour', SEARCH_HOUR_LIMIT),
];

/** `contains` passes % and _ to the database as wildcards, so "%%%%%" would list everything. */
const literal = (q: string): string => q.replace(/[\\%_]/g, (c) => `\\${c}`);

/** `readQuery` runs after the role check, so someone who may not search learns nothing about the rules of the text. */
export const searchProfiles = async (actor: Actor, readQuery: () => string): Promise<ProfileHit[]> => {
  const teams = await requireHolder(actor);
  const q = readQuery();
  for (const l of limiters) {
    const r = await l.consume(actor.id);
    if (!r.allowed) throw new AppError(429, 'Too many searches. Wait a while and try again.');
  }
  const contains = { contains: literal(q), mode: 'insensitive' as const };
  const { profiles } = await holdableProfiles(prisma, actor.id, teams, { OR: [{ name: contains }, { names: { some: { name: contains } } }] }, SEARCH_MAX_HITS);
  const holder = new Map((await openHolds(prisma, profiles.map((p) => p.id))).map((h) => [h.profileId, h.userId]));
  return profiles.map((p) => {
    const by = holder.get(p.id);
    return { id: p.id, name: p.name, state: !by ? 'FREE' : by === actor.id ? 'MINE' : 'TAKEN' };
  });
};
