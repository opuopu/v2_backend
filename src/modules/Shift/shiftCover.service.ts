import type { TicketType } from '../../../generated/prisma/client';
import { features } from '../../config/features';
import { prisma } from '../../lib/prisma';
import { dhakaDay } from '../Ticket/ticket.owner';
import { salesWaitingByProfile } from '../Work/work.threads';

// T-332 / ADR 0069 §2: what the cover board adds to GET /shifts/live.
//   Everyone on the board gets, per profile, `waiting` (threads waiting on Sales), `oldestWaitAt`, `freeSince` (when
//   the last hold ended; null when held or never held) and `notified` (the 30-minute notice went out for this free
//   spell): numbers, times and a flag only, never a project, a client or a message.
//   Only the Lead of the team also gets:
//     profile  updatesDue (open Client update due tickets on the profile).
//     member   rostered (profiles on the member's allow list in that team) and workedToday (a shift started today,
//              Asia/Dhaka, open or ended).

const DHAKA_MS = 6 * 60 * 60 * 1000;

/** Reminders and Operation's own system tickets: open, but nobody is waiting on Sales for an answer. */
export const NOT_A_SALES_WAIT = ['CLIENT_UPDATE_DUE', 'NO_DAILY_LOG', 'ESCALATION', 'NEW_ORDER_UNASSIGNED', 'QC_WAITING'] as const satisfies readonly TicketType[];

export type SalesWaiting = { waiting: number; oldestWaitAt: Date | null };

/**
 * The one count of "waiting on Sales" per profile. T-333 / ADR 0070, ADR 0071 §3: the open threads whose turn is on
 * Sales (the turn model, never reminders), and when the oldest of them started waiting. Every screen and the alert
 * read this function, so a later change of the rule is made here only.
 */
export const salesWaitingFor = (profileIds: string[]): Promise<Map<string, SalesWaiting>> => salesWaitingByProfile(profileIds);

/** When each of these profiles became free: the end of its last hold. A profile never held has no entry. */
export const freeSinceFor = async (profileIds: string[]): Promise<Map<string, Date>> => {
  if (profileIds.length === 0) return new Map();
  const rows = await prisma.profileHold.groupBy({ by: ['profileId'], where: { profileId: { in: profileIds }, endedAt: { not: null } }, _max: { endedAt: true } });
  return new Map(rows.flatMap((r) => (r._max.endedAt ? [[r.profileId, r._max.endedAt] as const] : [])));
};

/** The claim of the 30-minute notice for one free spell of a profile (the spell starts when its last hold ended). */
export const needsSomeoneKey = (profileId: string, freeSince: Date | null): string => `needs-someone:${profileId}:${freeSince ? freeSince.toISOString() : 'never'}`;

export type LeadCover = {
  profile: (row: { profileId: string; teamId: string | null; holder: unknown }) => SalesWaiting & { freeSince: Date | null; notified: boolean; updatesDue?: number };
  member: (teamId: string, userId: string) => { rostered?: number; workedToday?: boolean };
};

export const leadCover = async (ledTeamIds: string[], profiles: { id: string; salesTeamId: string | null }[], now: Date = new Date()): Promise<LeadCover> => {
  const all = profiles.map((p) => p.id);
  const [waiting, freeSince] = await Promise.all([salesWaitingFor(all), freeSinceFor(all)]);
  const claims = all.length ? await prisma.rateLimitCounter.findMany({ where: { key: { in: all.map((id) => needsSomeoneKey(id, freeSince.get(id) ?? null)) } }, select: { key: true } }) : [];
  const claimed = new Set(claims.map((c) => c.key));
  const shared = (row: { profileId: string; holder: unknown }) => {
    const since = row.holder ? null : (freeSince.get(row.profileId) ?? null);
    return { ...(waiting.get(row.profileId) ?? { waiting: 0, oldestWaitAt: null }), freeSince: since, notified: !row.holder && claimed.has(needsSomeoneKey(row.profileId, since)) };
  };
  if (ledTeamIds.length === 0) return { profile: shared, member: () => ({}) };
  const led = new Set(ledTeamIds);
  const ids = profiles.filter((p) => p.salesTeamId && led.has(p.salesTeamId)).map((p) => p.id);
  const dayStart = new Date(dhakaDay(now).getTime() - DHAKA_MS);
  const [due, allows, sessions] = await Promise.all([
    // T-337: no Updates due figures while FEATURE_CLIENT_UPDATES is off.
    ids.length && features.clientUpdates
      ? prisma.ticket.groupBy({ by: ['profileId'], where: { profileId: { in: ids }, ownerSide: 'SALES', status: 'OPEN', type: 'CLIENT_UPDATE_DUE' }, _count: { _all: true } })
      : [],
    prisma.profileAllow.findMany({ where: { profile: { salesTeamId: { in: ledTeamIds }, isActive: true } }, select: { userId: true, profile: { select: { salesTeamId: true } } } }),
    prisma.shiftSession.findMany({
      where: { startedAt: { gte: dayStart }, user: { memberships: { some: { unitId: { in: ledTeamIds } } } } },
      select: { userId: true },
      distinct: ['userId'],
    }),
  ]);
  const updatesDue = new Map(due.map((d) => [d.profileId, d._count._all]));
  const rostered = new Map<string, number>();
  for (const a of allows) {
    const key = `${a.profile.salesTeamId}:${a.userId}`;
    rostered.set(key, (rostered.get(key) ?? 0) + 1);
  }
  const worked = new Set(sessions.map((s) => s.userId));
  return {
    profile: (row) => ({ ...shared(row), ...(row.teamId && led.has(row.teamId) ? { updatesDue: updatesDue.get(row.profileId) ?? 0 } : {}) }),
    member: (teamId, userId) => (led.has(teamId) ? { rostered: rostered.get(`${teamId}:${userId}`) ?? 0, workedToday: worked.has(userId) } : {}),
  };
};
