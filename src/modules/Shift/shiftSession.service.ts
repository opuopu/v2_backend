import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getOrgTree } from '../../authz/orgTree';
import { departmentKindOf, isWriter, leadsSalesTeam as leadsTeamOrAbove } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { HOLDER_CHANGED, queueFanout } from '../Notification/notification.fanout';
import { sidePeopleIds } from '../Work/work.access';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { FORBIDDEN, NOT_FOUND, currentShiftId, dhakaMinutes } from './shift.service';
import { latestHandoverNote, queueHandoverNote } from '../Ai/features/handoverNote';

// T-276 / ADR 0060 §5: Start shift, take and release profiles mid-shift, End shift, and the logout release.
// Who may hold: a member (any position, so a Lead acting as a member too) of the profile's own Sales team.
// A member with profile_allows rows may hold only those profiles. Taking a held profile is Take over (T-277).

export const VIEW_ONLY = 'You have view-only access.';
export const ALREADY_ON_SHIFT = 'You are already on shift. End it first, or add profiles to it.';
export const NOT_ON_SHIFT = 'You are not on shift. Start a shift first.';
export const NOTHING_TICKED = 'Tick at least one profile.';
export const NOT_HELD_BY_YOU = 'You do not hold this profile.';
export const SOMETHING_CHANGED = 'Something changed. Reload and try again.';
export const notAllowed = (profile: string) => `Your Lead has not given you ${profile}. Ask your Lead.`;
// ADR 0102 §8: what a plain Sales member reads about a profile they do not hold: no profile name, no holder name.
export const NOT_ALLOWED_PLAIN = 'Your Lead has not given you this profile. Ask your Lead.';
export const HELD_PLAIN = 'Someone else holds this profile. Pick another, or take over.';
export const heldBy = (profile: string, name: string, since: Date) =>
  `${profile} is held by ${name} since ${clock(since)}. Pick another, or take over.`;
export const justTook = (name: string, profile: string) => `${name} just took ${profile}. Pick another, or take over.`;

export { HOLDER_CHANGED };
const MEETING_WINDOW_MS = 24 * 60 * 60 * 1000;

export type Tx = Prisma.TransactionClient;
type EndReason = 'END_SHIFT' | 'LOGOUT' | 'AUTO_SHIFT_END';

const clockFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', hour: 'numeric', minute: '2-digit', hour12: true });
/** "10:02 AM", Asia/Dhaka. */
export const clock = (d: Date): string => clockFormat.format(d);
/** "10 PM" on the hour, else "10:30 PM". */
const shortClock = (d: Date): string => clock(d).replace(':00 ', ' ');

/** Sales teams the person is a member of directly (any position). Managers above a team are not members. */
export const memberSalesTeams = (actor: Actor, tree: OrgTree): string[] =>
  actor.memberships
    .filter((m) => {
      const u = tree.get(m.unitId);
      return !!u && u.type === 'TEAM' && u.isActive && departmentKindOf(tree, u.id) === 'SALES';
    })
    .map((m) => m.unitId);

/** Refuses Viewers, Ops people and Sales people outside a team. Returns the person's Sales teams. */
export const requireHolder = async (actor: Actor): Promise<string[]> => {
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  const teams = memberSalesTeams(actor, await getOrgTree());
  if (teams.length === 0) throw new AppError(403, FORBIDDEN);
  return teams;
};

/** T-283 flag: may hold profiles at all (a direct Sales team member, not Super Admin, not a Viewer). */
export const canHoldProfiles = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) && actor.systemRole !== 'SUPER_ADMIN' && memberSalesTeams(actor, tree).length > 0;

/** ADR 0102 §8: a plain member of the profile's Sales team, so its name is hidden from them while they do not hold it. */
export const hidesNames = async (actor: Actor, salesTeamId: string | null): Promise<boolean> =>
  actor.systemRole === 'USER' && !(salesTeamId && leadsTeamOrAbove(actor, await getOrgTree(), salesTeamId));

export type ProfileRow = { id: string; name: string; salesTeamId: string | null };

/** The team profiles the person may hold, and whether a Lead limited them with an allow list. */
export const holdableProfiles = async (db: Tx, userId: string, teams: string[], narrow: Prisma.ProfileWhereInput = {}, take?: number) => {
  const allows = await db.profileAllow.findMany({ where: { userId }, select: { profileId: true } });
  const limited = allows.length > 0;
  const profiles: ProfileRow[] = await db.profile.findMany({
    where: { AND: [{ isActive: true, salesTeamId: { in: teams }, ...(limited ? { id: { in: allows.map((a) => a.profileId) } } : {}) }, narrow] },
    select: { id: true, name: true, salesTeamId: true },
    orderBy: { name: 'asc' },
    ...(take ? { take } : {}),
  });
  return { limited, profiles };
};

/**
 * Every requested profile must be holdable. Another team's profile is a plain refusal; outside the allow list says so,
 * by name only to a Leader of the team.
 */
export const checkRequested = async (db: Tx, actor: Actor, teams: string[], profileIds: string[]): Promise<ProfileRow[]> => {
  const { profiles } = await holdableProfiles(db, actor.id, teams);
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const out: ProfileRow[] = [];
  for (const id of profileIds) {
    const p = byId.get(id);
    if (p) {
      out.push(p);
      continue;
    }
    const other = await db.profile.findUnique({ where: { id }, select: { name: true, salesTeamId: true, isActive: true } });
    if (other && other.isActive && other.salesTeamId && teams.includes(other.salesTeamId)) {
      throw new AppError(403, (await hidesNames(actor, other.salesTeamId)) ? NOT_ALLOWED_PLAIN : notAllowed(other.name));
    }
    throw new AppError(403, FORBIDDEN);
  }
  return out;
};

export const openHolds = (db: Tx, profileIds: string[]) =>
  db.profileHold.findMany({
    where: { profileId: { in: profileIds }, endedAt: null },
    select: { id: true, profileId: true, userId: true, startedAt: true, isTemporary: true, user: { select: { fullName: true } } },
  });

/** Refuses when any of the profiles is held already (by anyone, the caller included). */
const refuseHeld = async (db: Tx, actor: Actor, profiles: ProfileRow[]): Promise<void> => {
  const held = await openHolds(db, profiles.map((p) => p.id));
  if (held.length === 0) return;
  const h = held[0];
  const p = profiles.find((x) => x.id === h.profileId);
  if (h.userId !== actor.id && (await hidesNames(actor, p?.salesTeamId ?? null))) throw new AppError(409, HELD_PLAIN);
  throw new AppError(409, heldBy(p?.name ?? '', h.user.fullName, h.startedAt));
};

/** The next time the shift's end time comes round after now (Asia/Dhaka, whole minutes). */
export const plannedEndFor = (endTime: string, now: Date): Date => {
  const end = Number(endTime.slice(0, 2)) * 60 + Number(endTime.slice(3, 5));
  const delta = (end - dhakaMinutes(now) + 1440) % 1440 || 1440;
  const base = new Date(now);
  base.setUTCSeconds(0, 0);
  return new Date(base.getTime() + delta * 60_000);
};

// HOLD_STARTED / HOLD_ENDED go only to the profile's projects in the Open tab; the audit log keeps the full record.
export const writeHoldEvents = async (db: Tx, profileId: string, actorId: string | null, type: 'HOLD_STARTED' | 'HOLD_ENDED', meta: Prisma.InputJsonObject) => {
  const projects = await db.project.findMany({ where: { profileId, workOpen: true }, select: { id: true, currentOrderId: true } });
  if (projects.length === 0) return;
  await db.workEvent.createMany({
    data: projects.map((p) => ({ projectId: p.id, orderId: p.currentOrderId, type, actorId, meta })),
  });
};

// T-277: `extra` adds people to one event. T-282: `oldHolderId` is the person who held the profile before the change
// (and so lost its projects); null when nobody held it.
export type HoldChange = { profileId: string; teamId: string | null; holderId: string | null; oldHolderId: string | null; extra?: string[] };

/**
 * T-282 / ADR 0060 §5: one holder.changed event per hold change, ids only (profile, team, old holder, new holder).
 * Recipients: the actor, the new holder, the old holder (who lost access, so their lists drop the projects), and the
 * Leads and Managers of the profile's Sales team. Nobody on another team and no Ops person. Called only after the
 * commit; it queues one fan-out job per event and the worker sends the broadcast.
 */
export const holderChangeRecipients = (actorId: string | null, c: HoldChange, leaders: string[]): string[] => [
  ...new Set([...(actorId ? [actorId] : []), ...(c.holderId ? [c.holderId] : []), ...(c.oldHolderId ? [c.oldHolderId] : []), ...(c.extra ?? []), ...leaders]),
];

export const publishHolderChanges = async (actorId: string | null, changes: HoldChange[]): Promise<void> => {
  if (changes.length === 0) return;
  const tree = await getOrgTree();
  const leadersOf = new Map<string, string[]>();
  for (const t of new Set(changes.map((c) => c.teamId).filter((t): t is string => !!t))) {
    leadersOf.set(t, await sidePeopleIds(prisma, tree, t, { leadersOnly: true }));
  }
  for (const c of changes) {
    const userIds = holderChangeRecipients(actorId, c, c.teamId ? (leadersOf.get(c.teamId) ?? []) : []);
    await queueFanout({
      userIds,
      event: { type: HOLDER_CHANGED, profileId: c.profileId, teamId: c.teamId, oldHolderId: c.oldHolderId, holderId: c.holderId },
    });
  }
};

export const isUniqueConflict = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2002';

/** A unique-index conflict on start or add, as a friendly 409: the caller's own open session, or the profile someone just took. */
export const friendlyConflict = async (actor: Actor, profiles: ProfileRow[], checkSession: boolean): Promise<never> => {
  if (checkSession && (await prisma.shiftSession.findFirst({ where: { userId: actor.id, endedAt: null }, select: { id: true } }))) {
    throw new AppError(409, ALREADY_ON_SHIFT);
  }
  const held = await openHolds(prisma, profiles.map((p) => p.id));
  const h = held[0];
  if (h) {
    const p = profiles.find((x) => x.id === h.profileId);
    throw new AppError(409, (await hidesNames(actor, p?.salesTeamId ?? null)) ? HELD_PLAIN : justTook(h.user.fullName, p?.name ?? ''));
  }
  throw new AppError(409, SOMETHING_CHANGED);
};

const takeHold = async (db: Tx, actorId: string, session: { id: string; shiftId: string }, p: ProfileRow, now: Date) => {
  const hold = await db.profileHold.create({
    data: { profileId: p.id, userId: actorId, shiftId: session.shiftId, shiftSessionId: session.id, startedAt: now },
    select: { id: true },
  });
  await writeAudit(db, {
    entity: 'PROFILE_HOLD',
    entityId: hold.id,
    action: 'HOLD_TAKE',
    actorId,
    meta: { profileId: p.id, shiftSessionId: session.id, shiftId: session.shiftId },
  });
  await writeHoldEvents(db, p.id, actorId, 'HOLD_STARTED', { profileId: p.id, userId: actorId, isTemporary: false });
  return hold;
};

/**
 * ADR 0127: a Sales member who has just made a profile by adding an order holds it in their open shift session, so they
 * can work on the order at once. Nobody held the new profile. False when they are not on shift.
 */
export const holdNewProfile = async (db: Tx, actorId: string, profile: ProfileRow, now: Date): Promise<boolean> => {
  const session = await db.shiftSession.findFirst({ where: { userId: actorId, endedAt: null }, select: { id: true, shiftId: true } });
  if (!session) return false;
  await takeHold(db, actorId, session, profile, now);
  return true;
};

type OpenHold = { id: string; profileId: string; userId: string; isTemporary: boolean; profile: { salesTeamId: string | null } };

/** Ends open holds with a reason. Only rows still open are touched, so a hold ended meanwhile is skipped. */
const endHolds = async (db: Tx, actorId: string | null, holds: OpenHold[], reason: EndReason, now: Date): Promise<HoldChange[]> => {
  const changes: HoldChange[] = [];
  for (const h of holds) {
    const done = await db.profileHold.updateMany({ where: { id: h.id, endedAt: null }, data: { endedAt: now, endedReason: reason } });
    if (done.count === 0) continue;
    await writeAudit(db, {
      entity: 'PROFILE_HOLD',
      entityId: h.id,
      action: 'HOLD_RELEASE',
      actorId,
      meta: { profileId: h.profileId, userId: h.userId, reason, isTemporary: h.isTemporary },
    });
    await writeHoldEvents(db, h.profileId, actorId, 'HOLD_ENDED', { profileId: h.profileId, userId: h.userId, reason });
    changes.push({ profileId: h.profileId, teamId: h.profile.salesTeamId, holderId: null, oldHolderId: h.userId });
  }
  return changes;
};

const openHoldSelect = { id: true, profileId: true, userId: true, isTemporary: true, profile: { select: { salesTeamId: true } } } as const;

// ───────────────────────── Counts for the shift screens ─────────────────────────

type ProfileCounts = { openProjects: number; openRequests: number; openTickets: number; meetings: number; firstMeetingAt: Date | null };

/**
 * Plain counts until AI writes the handover (Phase 4). Open requests: work items the Operation side sent that still wait
 * on Sales (New or Acknowledged, not cancelled). Meetings: project meetings not cancelled in the next 24 hours.
 */
export const countsFor = async (profileIds: string[], now: Date): Promise<Map<string, ProfileCounts>> => {
  const out = new Map<string, ProfileCounts>(profileIds.map((id) => [id, { openProjects: 0, openRequests: 0, openTickets: 0, meetings: 0, firstMeetingAt: null }]));
  if (profileIds.length === 0) return out;
  const [open, requests, meetings, tickets] = await Promise.all([
    prisma.project.groupBy({ by: ['profileId'], where: { profileId: { in: profileIds }, workOpen: true }, _count: { _all: true } }),
    prisma.workItem.findMany({
      where: { fromSide: 'OPERATION', status: { in: ['NEW', 'ACKNOWLEDGED'] }, cancelledAt: null, project: { profileId: { in: profileIds } } },
      select: { project: { select: { profileId: true } } },
    }),
    prisma.updateMeeting.findMany({
      where: {
        cancelledAt: null,
        scheduledAt: { gte: now, lt: new Date(now.getTime() + MEETING_WINDOW_MS) },
        project: { profileId: { in: profileIds } },
      },
      select: { scheduledAt: true, project: { select: { profileId: true } } },
      orderBy: { scheduledAt: 'asc' },
    }),
    // T-290: open Sales-side tickets (Request info) on each profile.
    prisma.ticket.groupBy({ by: ['profileId'], where: { profileId: { in: profileIds }, ownerSide: 'SALES', status: 'OPEN' }, _count: { _all: true } }),
  ]);
  for (const g of tickets) if (g.profileId && out.has(g.profileId)) out.get(g.profileId)!.openTickets = g._count._all;
  for (const g of open) if (g.profileId) out.get(g.profileId)!.openProjects = g._count._all;
  for (const r of requests) {
    const c = r.project.profileId ? out.get(r.project.profileId) : undefined;
    if (c) c.openRequests += 1;
  }
  for (const m of meetings) {
    const c = m.project?.profileId ? out.get(m.project.profileId) : undefined;
    if (!c) continue;
    c.meetings += 1;
    c.firstMeetingAt ??= m.scheduledAt;
  }
  return out;
};

export type Handover = { openRequests: number; meetings: number; firstMeetingAt: Date | null; text: string };

/** "2 open requests · 1 meeting 10 PM", or "Nothing open on these profiles." */
export const handoverOf = (counts: ProfileCounts[]): Handover => {
  const openRequests = counts.reduce((n, c) => n + c.openRequests, 0);
  const meetings = counts.reduce((n, c) => n + c.meetings, 0);
  const firstMeetingAt = counts.reduce<Date | null>((d, c) => (c.firstMeetingAt && (!d || c.firstMeetingAt < d) ? c.firstMeetingAt : d), null);
  const parts: string[] = [];
  if (openRequests) parts.push(`${openRequests} open request${openRequests === 1 ? '' : 's'}`);
  if (meetings && firstMeetingAt) parts.push(`${meetings} meeting${meetings === 1 ? '' : 's'} ${shortClock(firstMeetingAt)}`);
  return { openRequests, meetings, firstMeetingAt, text: parts.length ? parts.join(' · ') : 'Nothing open on these profiles.' };
};

// ───────────────────────── Reads ─────────────────────────

/** My shift state for the shift card and the End shift confirm, or null when not on shift. */
export const myShift = async (actor: Actor) => {
  const session = await prisma.shiftSession.findFirst({
    where: { userId: actor.id, endedAt: null },
    select: {
      id: true,
      shiftId: true,
      startedAt: true,
      plannedEndAt: true,
      shift: { select: { name: true } },
      holds: {
        where: { endedAt: null },
        select: { id: true, profileId: true, isTemporary: true, startedAt: true, profile: { select: { name: true } } },
        orderBy: { startedAt: 'asc' },
      },
    },
  });
  if (!session) return null;
  const counts = await countsFor(session.holds.map((h) => h.profileId), new Date());
  const holds = session.holds.map((h) => ({
    id: h.id,
    profileId: h.profileId,
    profileName: h.profile.name,
    isTemporary: h.isTemporary,
    startedAt: h.startedAt,
    openRequests: counts.get(h.profileId)?.openRequests ?? 0,
    openTickets: counts.get(h.profileId)?.openTickets ?? 0,
  }));
  return {
    id: session.id,
    shiftId: session.shiftId,
    shiftName: session.shift.name,
    startedAt: session.startedAt,
    plannedEndAt: session.plannedEndAt,
    holds,
    openRequests: holds.reduce((n, h) => n + h.openRequests, 0),
    // T-290: the shift card and the End shift confirm count open tickets on the held profiles.
    openTickets: holds.reduce((n, h) => n + h.openTickets, 0),
    // T-331: the handover note of this shift (the newest one asked since it started) and its plain-count fallback,
    // so the Sales dashboard shows it again after a reload.
    handoverNote: await latestHandoverNote(actor.id, session.startedAt),
    handoverText: handoverOf(session.holds.map((h) => counts.get(h.profileId)!).filter(Boolean)).text,
  };
};

/**
 * Data for the Start shift page: active shifts (the current one marked), profiles with counts and holder, the handover.
 * ADR 0102 §8: a Leader gets every profile they may hold; on a team where the person is a plain member, only the
 * profiles they hold now. They find the others with the profile search.
 */
export const startData = async (actor: Actor) => {
  const teams = await requireHolder(actor);
  const now = new Date();
  const shifts = await prisma.shift.findMany({
    where: { isActive: true },
    select: { id: true, name: true, startTime: true, endTime: true, isActive: true },
    orderBy: [{ startTime: 'asc' }, { name: 'asc' }],
  });
  const current = currentShiftId(shifts, now);
  const tree = await getOrgTree();
  const { limited, profiles } = await holdableProfiles(prisma, actor.id, teams, {
    OR: [{ salesTeamId: { in: teams.filter((t) => leadsTeamOrAbove(actor, tree, t)) } }, { holds: { some: { userId: actor.id, endedAt: null } } }],
  });
  const ids = profiles.map((p) => p.id);
  const [counts, holds] = await Promise.all([countsFor(ids, now), openHolds(prisma, ids)]);
  const holderOf = new Map(holds.map((h) => [h.profileId, h]));
  const rows = profiles.map((p) => {
    const h = holderOf.get(p.id);
    const c = counts.get(p.id)!;
    return {
      id: p.id,
      name: p.name,
      teamId: p.salesTeamId,
      openProjects: c.openProjects,
      openRequests: c.openRequests,
      openTickets: c.openTickets,
      meetings: c.meetings,
      firstMeetingAt: c.firstMeetingAt,
      holder: h ? { userId: h.userId, name: h.user.fullName, since: h.startedAt, isMe: h.userId === actor.id, isTemporary: h.isTemporary } : null,
    };
  });
  return {
    shifts: shifts.map((s) => ({ ...s, isCurrent: s.id === current })),
    currentShiftId: current,
    limited,
    profiles: rows,
    handover: handoverOf(rows.filter((r) => !r.holder).map((r) => counts.get(r.id)!)),
    session: await myShift(actor),
  };
};

// ───────────────────────── Writes ─────────────────────────

export const startShift = async (actor: Actor, input: { shiftId: string; profileIds: string[] }) => {
  const teams = await requireHolder(actor);
  const profileIds = [...new Set(input.profileIds)];
  if (profileIds.length === 0) throw new AppError(400, NOTHING_TICKED);
  const shift = await prisma.shift.findUnique({ where: { id: input.shiftId }, select: { id: true, endTime: true, isActive: true } });
  if (!shift || !shift.isActive) throw new AppError(404, NOT_FOUND);
  if (await prisma.shiftSession.findFirst({ where: { userId: actor.id, endedAt: null }, select: { id: true } })) {
    throw new AppError(409, ALREADY_ON_SHIFT);
  }
  const profiles = await checkRequested(prisma, actor, teams, profileIds);
  await refuseHeld(prisma, actor, profiles);

  const now = new Date();
  const changes = await prisma
    .$transaction(async (tx) => {
      const session = await tx.shiftSession.create({
        data: { userId: actor.id, shiftId: shift.id, startedAt: now, plannedEndAt: plannedEndFor(shift.endTime, now) },
        select: { id: true, shiftId: true },
      });
      await writeAudit(tx, {
        entity: 'SHIFT_SESSION',
        entityId: session.id,
        action: 'SHIFT_START',
        actorId: actor.id,
        meta: { shiftId: shift.id, profileIds: profiles.map((p) => p.id) },
      });
      const out: HoldChange[] = [];
      for (const p of profiles) {
        await takeHold(tx, actor.id, session, p, now);
        out.push({ profileId: p.id, teamId: p.salesTeamId, holderId: actor.id, oldHolderId: null });
      }
      return out;
    })
    .catch(async (err) => (isUniqueConflict(err) ? friendlyConflict(actor, profiles, true) : Promise.reject(err)));

  await publishHolderChanges(actor.id, changes);
  // T-312: the AI handover note for the profiles just taken runs as a job; null keeps the plain count.
  const handoverNote = await queueHandoverNote(actor, profiles.map((p) => p.id));
  const session = await myShift(actor);
  return session && { ...session, handoverNote };
};

export const openSession = (userId: string) =>
  prisma.shiftSession.findFirst({ where: { userId, endedAt: null }, select: { id: true, shiftId: true } });

/** The active shift a session is started on; 404 when missing or switched off. */
export const activeShift = async (shiftId: string) => {
  const shift = await prisma.shift.findUnique({ where: { id: shiftId }, select: { id: true, endTime: true, isActive: true } });
  if (!shift || !shift.isActive) throw new AppError(404, NOT_FOUND);
  return shift;
};

/**
 * Changeover (2026-12-08): opens the caller's shift inside a take-over transaction, so a person who arrives before the
 * outgoing holder releases can start by taking a held profile. Refuses when a session opened meanwhile.
 */
export const openSessionIn = async (tx: Tx, userId: string, shift: { id: string; endTime: string }, now: Date, profileIds: string[]) => {
  if (await tx.shiftSession.findFirst({ where: { userId, endedAt: null }, select: { id: true } })) throw new AppError(409, ALREADY_ON_SHIFT);
  const session = await tx.shiftSession.create({
    data: { userId, shiftId: shift.id, startedAt: now, plannedEndAt: plannedEndFor(shift.endTime, now) },
    select: { id: true, shiftId: true },
  });
  await writeAudit(tx, { entity: 'SHIFT_SESSION', entityId: session.id, action: 'SHIFT_START', actorId: userId, meta: { shiftId: shift.id, profileIds, via: 'TAKE_OVER' } });
  return session;
};

/** Mid-shift: take one more free profile. */
export const addProfile = async (actor: Actor, profileId: string) => {
  const teams = await requireHolder(actor);
  const session = await openSession(actor.id);
  if (!session) throw new AppError(409, NOT_ON_SHIFT);
  const profiles = await checkRequested(prisma, actor, teams, [profileId]);
  await refuseHeld(prisma, actor, profiles);
  const now = new Date();
  await prisma
    .$transaction((tx) => takeHold(tx, actor.id, session, profiles[0], now))
    .catch(async (err) => (isUniqueConflict(err) ? friendlyConflict(actor, profiles, false) : Promise.reject(err)));
  await publishHolderChanges(actor.id, [{ profileId, teamId: profiles[0].salesTeamId, holderId: actor.id, oldHolderId: null }]);
  return myShift(actor);
};

/** Mid-shift: release one of my profiles. The data model has no single-release reason, so it ends as END_SHIFT. */
export const releaseProfile = async (actor: Actor, profileId: string) => {
  await requireHolder(actor);
  const hold = await prisma.profileHold.findFirst({ where: { profileId, userId: actor.id, endedAt: null }, select: openHoldSelect });
  if (!hold) throw new AppError(404, NOT_HELD_BY_YOU);
  const now = new Date();
  const changes = await prisma.$transaction((tx) => endHolds(tx, actor.id, [hold], 'END_SHIFT', now));
  await publishHolderChanges(actor.id, changes);
  return myShift(actor);
};

/**
 * Ends the person's open session and every open hold in it (temporary ones too). No role check: anyone may end
 * their own shift, and logout calls this. Returns false when nothing was open.
 */
export const endOpenSession = async (userId: string, reason: EndReason): Promise<boolean> => {
  const session = await prisma.shiftSession.findFirst({ where: { userId, endedAt: null }, select: { id: true } });
  if (!session) return false;
  const now = new Date();
  const changes = await prisma.$transaction(async (tx) => {
    const done = await tx.shiftSession.updateMany({ where: { id: session.id, endedAt: null }, data: { endedAt: now, endedReason: reason } });
    if (done.count === 0) return null;
    const holds = await tx.profileHold.findMany({ where: { shiftSessionId: session.id, endedAt: null }, select: openHoldSelect });
    const out = await endHolds(tx, userId, holds, reason, now);
    await writeAudit(tx, {
      entity: 'SHIFT_SESSION',
      entityId: session.id,
      action: 'SHIFT_END',
      actorId: userId,
      meta: { reason, profileIds: out.map((c) => c.profileId) },
    });
    return out;
  });
  if (!changes) return false;
  await publishHolderChanges(userId, changes);
  return true;
};

export const endShift = async (actor: Actor): Promise<boolean> => endOpenSession(actor.id, 'END_SHIFT');

export const SHIFT_AUTO_ENDED_TEXT = 'Your shift ended. Your profiles were released.';
export const SHIFT_AUTO_ENDED_TITLE = 'Shift ended';

/**
 * T-278: the minute job ends a forgotten session and its open holds as AUTO_SHIFT_END, with no actor in the audit
 * rows, and tells the member once. A session End shift or logout closed meanwhile is skipped (returns false).
 */
export const autoEndSession = async (session: { id: string; userId: string }, now: Date): Promise<boolean> => {
  const reason = 'AUTO_SHIFT_END' as const;
  const result = await prisma.$transaction(async (tx) => {
    const done = await tx.shiftSession.updateMany({ where: { id: session.id, endedAt: null }, data: { endedAt: now, endedReason: reason } });
    if (done.count === 0) return null;
    const holds = await tx.profileHold.findMany({ where: { shiftSessionId: session.id, endedAt: null }, select: openHoldSelect });
    const changes = await endHolds(tx, null, holds, reason, now);
    await writeAudit(tx, {
      entity: 'SHIFT_SESSION',
      entityId: session.id,
      action: 'SHIFT_END',
      actorId: null,
      meta: { reason, userId: session.userId, profileIds: changes.map((c) => c.profileId) },
    });
    const sent = await notify(
      tx,
      [session.userId],
      NOTIFICATION_TYPE.SHIFT_AUTO_ENDED,
      { shiftSessionId: session.id, profileIds: changes.map((c) => c.profileId), text: SHIFT_AUTO_ENDED_TEXT, title: SHIFT_AUTO_ENDED_TITLE },
      { push: { userIds: [session.userId], notice: { title: SHIFT_AUTO_ENDED_TITLE, body: SHIFT_AUTO_ENDED_TEXT, tag: `shift-${session.id}`, url: '/my-work', type: NOTIFICATION_TYPE.SHIFT_AUTO_ENDED } } },
    );
    return { changes, sent };
  });
  if (!result) return false;
  await result.sent.publish();
  await publishHolderChanges(session.userId, result.changes);
  return true;
};
