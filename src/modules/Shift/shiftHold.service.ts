import AppError from '../../errors/AppError';
import { getOrgTree } from '../../authz/orgTree';
import { ancestorsOf, isSalesTeam, isWriter, leadsSalesTeam as leadsTeamOrAbove, salesManagerTeamIds } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type { RateLimiter } from '../../lib/rateLimiter';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { FORBIDDEN } from './shift.service';
import { queueHandoverNote } from '../Ai/features/handoverNote';
import { nobodyHoldingProfiles } from './shiftAuto.service';
import { leadCover } from './shiftCover.service';
import {
  NOT_ON_SHIFT,
  SOMETHING_CHANGED,
  activeShift,
  openSessionIn,
  VIEW_ONLY,
  checkRequested,
  countsFor,
  friendlyConflict,
  heldBy,
  isUniqueConflict,
  memberSalesTeams,
  myShift,
  openHolds,
  openSession,
  publishHolderChanges,
  requireHolder,
  writeHoldEvents,
  type ProfileRow,
  type Tx,
} from './shiftSession.service';

// T-277 / ADR 0060 §4-§5: Take over (a member), and the Lead actions Release, Give to, Temporary access and the
// allow list, plus the Live profiles data. A Lead here is the Head of the profile's Sales team, a Sales department
// Manager above it, or Super Admin; every action checks it on the server.

export const NOBODY_HOLDS = 'Nobody holds this profile now.';
export const PROFILE_GONE = 'Profile not found. Reload and try again.';
export const youHold = (profile: string) => `You already hold ${profile}.`;
export const alreadyHolds = (name: string, profile: string) => `${name} already holds ${profile}.`;
export const memberOffShift = (name: string) => `${name} is not on shift. They need to start a shift first.`;
export const notTheirs = (name: string, profile: string) => `${name} is not allowed ${profile}. Use Temporary access or change their profiles.`;
export const NOT_A_MEMBER = 'This person is not a member of the profile’s team.';
export const ALREADY_ALLOWED = 'This profile is already on the list.';
export const NOT_ON_LIST = 'This profile is not on the list.';

// Take over is rate limited per person in the shared Postgres store (ADR 0054).
export const TAKE_OVER_LIMIT = { max: 10, windowMs: 60_000 } as const;
export const holdRateLimitStore = newSharedRateLimitStore();
const takeOverLimiter: RateLimiter = createSharedRateLimiter(holdRateLimitStore, 'hold-take-over', TAKE_OVER_LIMIT);

const limitTakeOver = async (userId: string): Promise<void> => {
  const r = await takeOverLimiter.consume(userId);
  if (!r.allowed) throw new AppError(429, `You are doing that too fast. Try again in ${r.retryAfterSeconds} seconds.`);
};

// ───────────────────────── Who is a Lead ─────────────────────────

/** Head of this Sales team, a Sales department Manager above it, or Super Admin. */
export const leadsSalesTeam = (actor: Actor, tree: OrgTree, teamId: string | null): boolean =>
  !!teamId &&
  isWriter(actor) &&
  isSalesTeam(tree, teamId) &&
  (actor.systemRole === 'SUPER_ADMIN' ||
    actor.memberships.some((m) => m.unitId === teamId && m.position === 'HEAD') ||
    salesManagerTeamIds(actor, tree).includes(teamId));

/** The Sales teams the person leads in this sense. */
const ledTeams = (actor: Actor, tree: OrgTree): string[] =>
  [...tree.values()].filter((n) => n.type === 'TEAM' && leadsSalesTeam(actor, tree, n.id)).map((n) => n.id);

/** T-283 flag: leads at least one Sales team (the Live profiles page and the Nobody-holding lines). */
export const leadsAnySalesTeam = (actor: Actor, tree: OrgTree): boolean => ledTeams(actor, tree).length > 0;

type LeadProfile = { id: string; name: string; salesTeamId: string };

/** Loads the profile and refuses unless the caller leads its team. */
const requireLeadOf = async (actor: Actor, profileId: string): Promise<LeadProfile> => {
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const p = await prisma.profile.findUnique({ where: { id: profileId }, select: { id: true, name: true, salesTeamId: true, isActive: true } });
  const tree = await getOrgTree();
  if (!p || !p.isActive || !p.salesTeamId || !leadsSalesTeam(actor, tree, p.salesTeamId)) {
    // Someone who leads nothing learns nothing about the profile.
    throw new AppError(p && p.isActive ? 403 : 404, p && p.isActive ? FORBIDDEN : PROFILE_GONE);
  }
  return { id: p.id, name: p.name, salesTeamId: p.salesTeamId };
};

/** The member must belong to the team directly and be active. */
const requireTeamMember = async (userId: string, teamId: string) => {
  const m = await prisma.membership.findFirst({
    where: { userId, unitId: teamId, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { user: { select: { id: true, fullName: true } } },
  });
  if (!m) throw new AppError(403, NOT_A_MEMBER);
  return m.user;
};

// ───────────────────────── Shared steps ─────────────────────────

type Held = { id: string; profileId: string; userId: string; startedAt: Date; isTemporary: boolean; user: { fullName: string } };

const currentHold = async (profileId: string): Promise<Held | null> => (await openHolds(prisma, [profileId]))[0] ?? null;

/** Ends one open hold; a hold ended meanwhile rolls the whole action back with a friendly 409. */
const endHold = async (tx: Tx, h: Held, reason: 'LEAD_RELEASE' | 'TAKEN_OVER', actorId: string, now: Date): Promise<void> => {
  const done = await tx.profileHold.updateMany({ where: { id: h.id, endedAt: null }, data: { endedAt: now, endedReason: reason, endedById: actorId } });
  if (done.count === 0) throw new AppError(409, SOMETHING_CHANGED);
  await writeHoldEvents(tx, h.profileId, actorId, 'HOLD_ENDED', { profileId: h.profileId, userId: h.userId, reason, endedById: actorId });
};

const startHold = async (
  tx: Tx,
  actorId: string,
  holderId: string,
  session: { id: string; shiftId: string },
  profileId: string,
  now: Date,
  opts: { isTemporary?: boolean; grantedById?: string } = {},
) => {
  const hold = await tx.profileHold.create({
    data: {
      profileId,
      userId: holderId,
      shiftId: session.shiftId,
      shiftSessionId: session.id,
      startedAt: now,
      isTemporary: opts.isTemporary ?? false,
      grantedById: opts.grantedById ?? null,
    },
    select: { id: true },
  });
  await writeHoldEvents(tx, profileId, actorId, 'HOLD_STARTED', {
    profileId,
    userId: holderId,
    isTemporary: opts.isTemporary ?? false,
    ...(opts.grantedById ? { grantedById: opts.grantedById } : {}),
  });
  return hold;
};

const actorName = async (id: string): Promise<string> =>
  (await prisma.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? '';

/** One notice row for one person, with the bell line and push title from the v4 wording page. */
const notice = (tx: Tx, to: string, type: NotificationType, p: { profileId: string; profileName: string; byId: string; byName: string; text: string; title: string }) =>
  notify(tx, [to], type, { ...p }, { push: { userIds: [to], notice: { title: p.title, body: p.text, tag: `hold-${p.profileId}`, url: '/my-work', type } } });

/**
 * The notice to the person who just lost the profile. ADR 0102 §8: a plain member no longer holds it, so the notice
 * does not name it; a Leader of the team still reads the name.
 */
const lostNotice = async (
  tx: Tx,
  to: string,
  type: 'HOLD_TAKEN_OVER' | 'HOLD_RELEASED',
  profile: ProfileRow,
  by: { id: string; name: string },
) => {
  const tree = await getOrgTree();
  const above = new Set(profile.salesTeamId ? ancestorsOf(tree, profile.salesTeamId).map((u) => u.id) : []);
  const leads = await tx.membership.findFirst({ where: { userId: to, unitId: { in: [...above] }, position: { not: 'MEMBER' } }, select: { id: true } });
  const took = type === NOTIFICATION_TYPE.HOLD_TAKEN_OVER;
  const named = leads ? profile.name : null;
  const text = took
    ? `${by.name} took over ${named ?? 'one of your profiles'}. Your open tickets on it moved to them.`
    : `${by.name} released ${named ?? 'one of your profiles'} from you`;
  const title = `${named ?? 'Profile'} ${took ? 'taken over' : 'released'}`;
  return notify(
    tx,
    [to],
    type,
    { profileId: profile.id, ...(named ? { profileName: named } : {}), byId: by.id, byName: by.name, text, title },
    { push: { userIds: [to], notice: { title, body: text, tag: `hold-${profile.id}`, url: '/my-work', type } } },
  );
};

/** Runs a hold transaction; a unique-index race becomes a friendly 409. */
const runHoldTx = <T>(actor: Actor, profile: ProfileRow, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  prisma.$transaction(fn).catch(async (err) => (isUniqueConflict(err) ? friendlyConflict(actor, [profile], false) : Promise.reject(err)));

// ───────────────────────── Take over (member) ─────────────────────────

/**
 * A Sales member takes a profile of their team (allow list respected) from whoever holds it. Changeover
 * (2026-12-08): someone not on shift yet may pass `shiftId`; the shift opens in the same transaction, so the incoming
 * person never waits for the outgoing one to release.
 */
export const takeOver = async (actor: Actor, profileId: string, shiftId: string | null = null, opts: { quiet?: boolean } = {}) => {
  const teams = await requireHolder(actor);
  await limitTakeOver(actor.id);
  const open = await openSession(actor.id);
  if (!open && !shiftId) throw new AppError(409, NOT_ON_SHIFT);
  const shift = open ? null : await activeShift(shiftId as string);
  const [profile] = await checkRequested(prisma, actor, teams, [profileId]);
  const old = await currentHold(profileId);
  if (old?.userId === actor.id) throw new AppError(409, youHold(profile.name));
  const now = new Date();
  const byName = await actorName(actor.id);

  const publish = await runHoldTx(actor, profile, async (tx) => {
    const session = open ?? (await openSessionIn(tx, actor.id, shift!, now, [profileId]));
    // T-290: open tickets on the profile need no update; their owner is the current holder, worked out when read.
    if (old) await endHold(tx, old, 'TAKEN_OVER', actor.id, now);
    const hold = await startHold(tx, actor.id, actor.id, session, profileId, now);
    await writeAudit(tx, {
      entity: 'PROFILE_HOLD',
      entityId: hold.id,
      action: old ? 'HOLD_TAKE_OVER' : 'HOLD_TAKE',
      actorId: actor.id,
      meta: { profileId, shiftSessionId: session.id, fromHoldId: old?.id ?? null, fromUserId: old?.userId ?? null },
    });
    if (!old) return null;
    return lostNotice(tx, old.userId, NOTIFICATION_TYPE.HOLD_TAKEN_OVER, profile, { id: actor.id, name: byName });
  });
  await publish?.publish();
  await publishHolderChanges(actor.id, [{ profileId, teamId: profile.salesTeamId, holderId: actor.id, oldHolderId: old?.userId ?? null }]);
  // T-331: Start with profiles queues one note for all of them itself.
  if (opts.quiet) return null;
  // T-312: the AI handover note for the taken profile only; null keeps the plain count.
  const handoverNote = await queueHandoverNote(actor, [profileId]);
  const mine = await myShift(actor);
  return mine && { ...mine, handoverNote };
};

// ───────────────────────── Lead actions ─────────────────────────

/** Lead: ends the current hold as LEAD_RELEASE and tells the old holder. */
export const leadRelease = async (actor: Actor, profileId: string) => {
  const profile = await requireLeadOf(actor, profileId);
  const old = await currentHold(profileId);
  if (!old) throw new AppError(409, NOBODY_HOLDS);
  const now = new Date();
  const byName = await actorName(actor.id);
  const sent = await prisma.$transaction(async (tx) => {
    await endHold(tx, old, 'LEAD_RELEASE', actor.id, now);
    await writeAudit(tx, {
      entity: 'PROFILE_HOLD',
      entityId: old.id,
      action: 'HOLD_RELEASE',
      actorId: actor.id,
      meta: { profileId, userId: old.userId, reason: 'LEAD_RELEASE', isTemporary: old.isTemporary },
    });
    return lostNotice(tx, old.userId, NOTIFICATION_TYPE.HOLD_RELEASED, profile, { id: actor.id, name: byName });
  });
  await sent.publish();
  await publishHolderChanges(actor.id, [{ profileId, teamId: profile.salesTeamId, holderId: null, oldHolderId: old.userId }]);
  return liveProfileRow(profileId);
};

/** Shared by Give to and Temporary access: the member must be in the team and on shift. */
const memberOnShift = async (userId: string, teamId: string) => {
  const member = await requireTeamMember(userId, teamId);
  const session = await openSession(userId);
  if (!session) throw new AppError(409, memberOffShift(member.fullName));
  return { member, session };
};

/** Lead: moves the profile to a member on shift. The member's allow list counts; ends the old hold as LEAD_RELEASE. */
export const leadGive = async (actor: Actor, profileId: string, userId: string) => {
  const profile = await requireLeadOf(actor, profileId);
  const { member, session } = await memberOnShift(userId, profile.salesTeamId);
  const allows = await prisma.profileAllow.findMany({ where: { userId }, select: { profileId: true } });
  if (allows.length > 0 && !allows.some((a) => a.profileId === profileId)) throw new AppError(403, notTheirs(member.fullName, profile.name));
  const old = await currentHold(profileId);
  if (old?.userId === userId) throw new AppError(409, alreadyHolds(member.fullName, profile.name));
  const now = new Date();
  const byName = await actorName(actor.id);
  const row: ProfileRow = { id: profile.id, name: profile.name, salesTeamId: profile.salesTeamId };

  const publishes = await runHoldTx(actor, row, async (tx) => {
    const out: { publish: () => Promise<void> }[] = [];
    if (old) {
      await endHold(tx, old, 'LEAD_RELEASE', actor.id, now);
      out.push(await lostNotice(tx, old.userId, NOTIFICATION_TYPE.HOLD_RELEASED, row, { id: actor.id, name: byName }));
    }
    const hold = await startHold(tx, actor.id, userId, session, profileId, now, { grantedById: actor.id });
    await writeAudit(tx, {
      entity: 'PROFILE_HOLD',
      entityId: hold.id,
      action: 'HOLD_GIVE',
      actorId: actor.id,
      meta: { profileId, userId, shiftSessionId: session.id, fromHoldId: old?.id ?? null, fromUserId: old?.userId ?? null },
    });
    out.push(
      await notice(tx, userId, NOTIFICATION_TYPE.HOLD_GIVEN, {
        profileId,
        profileName: profile.name,
        byId: actor.id,
        byName,
        text: `${byName} gave you ${profile.name}`,
        title: `You hold ${profile.name}`,
      }),
    );
    return out;
  });
  for (const p of publishes) await p.publish();
  await publishHolderChanges(actor.id, [{ profileId, teamId: profile.salesTeamId, holderId: userId, oldHolderId: old?.userId ?? null }]);
  return liveProfileRow(profileId);
};

/**
 * Lead: one extra free profile for a member on shift until that shift ends (the hold sits in the member's session,
 * so End shift, logout and the auto release end it). No allow-list row needed.
 */
export const leadTemporaryAccess = async (actor: Actor, profileId: string, userId: string) => {
  const profile = await requireLeadOf(actor, profileId);
  const { session } = await memberOnShift(userId, profile.salesTeamId);
  const old = await currentHold(profileId);
  if (old) throw new AppError(409, heldBy(profile.name, old.user.fullName, old.startedAt));
  const now = new Date();
  const byName = await actorName(actor.id);
  const row: ProfileRow = { id: profile.id, name: profile.name, salesTeamId: profile.salesTeamId };

  const sent = await runHoldTx(actor, row, async (tx) => {
    const hold = await startHold(tx, actor.id, userId, session, profileId, now, { isTemporary: true, grantedById: actor.id });
    await writeAudit(tx, {
      entity: 'PROFILE_HOLD',
      entityId: hold.id,
      action: 'TEMP_ACCESS',
      actorId: actor.id,
      meta: { profileId, userId, shiftSessionId: session.id },
    });
    return notice(tx, userId, NOTIFICATION_TYPE.HOLD_TEMP_ACCESS, {
      profileId,
      profileName: profile.name,
      byId: actor.id,
      byName,
      text: `${byName} gave you ${profile.name} until the end of this shift`,
      title: 'Temporary access',
    });
  });
  await sent.publish();
  await publishHolderChanges(actor.id, [{ profileId, teamId: profile.salesTeamId, holderId: userId, oldHolderId: null }]);
  return liveProfileRow(profileId);
};

// ───────────────────────── Allow list ─────────────────────────

/** The member's teams the caller leads; refuses when there are none. */
const requireLeadOfMember = async (actor: Actor, userId: string): Promise<string[]> => {
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const tree = await getOrgTree();
  const memberships = await prisma.membership.findMany({ where: { userId, user: { deletedAt: null } }, select: { unitId: true } });
  const teams = memberships.map((m) => m.unitId).filter((t) => leadsSalesTeam(actor, tree, t));
  if (teams.length === 0) throw new AppError(403, FORBIDDEN);
  return teams;
};

/** The member's allow list, limited to the teams the caller leads. No rows means every team profile. */
export const listAllows = async (actor: Actor, userId: string) => {
  const teams = await requireLeadOfMember(actor, userId);
  const rows = await prisma.profileAllow.findMany({
    where: { userId, profile: { salesTeamId: { in: teams } } },
    select: { profileId: true, createdAt: true, profile: { select: { name: true, salesTeamId: true } } },
    orderBy: { profile: { name: 'asc' } },
  });
  return {
    userId,
    limited: rows.length > 0,
    profiles: rows.map((r) => ({ profileId: r.profileId, name: r.profile.name, teamId: r.profile.salesTeamId, addedAt: r.createdAt })),
  };
};

/** Adds one profile of the Lead's team to a member of that team. */
export const addAllow = async (actor: Actor, userId: string, profileId: string) => {
  const profile = await requireLeadOf(actor, profileId);
  await requireTeamMember(userId, profile.salesTeamId);
  if (await prisma.profileAllow.findUnique({ where: { profileId_userId: { profileId, userId } }, select: { id: true } })) {
    throw new AppError(409, ALREADY_ALLOWED);
  }
  await prisma
    .$transaction(async (tx) => {
      const row = await tx.profileAllow.create({ data: { profileId, userId, addedById: actor.id }, select: { id: true } });
      await writeAudit(tx, { entity: 'PROFILE_ALLOW', entityId: row.id, action: 'CREATE', actorId: actor.id, meta: { profileId, userId } });
    })
    .catch((err) => Promise.reject(isUniqueConflict(err) ? new AppError(409, ALREADY_ALLOWED) : err));
  return listAllows(actor, userId);
};

/** Removes one profile from a member's list. Removing the last row lets the member take any team profile again. */
export const removeAllow = async (actor: Actor, userId: string, profileId: string) => {
  await requireLeadOf(actor, profileId);
  const row = await prisma.profileAllow.findUnique({ where: { profileId_userId: { profileId, userId } }, select: { id: true } });
  if (!row) throw new AppError(404, NOT_ON_LIST);
  await prisma.$transaction(async (tx) => {
    const done = await tx.profileAllow.deleteMany({ where: { id: row.id } });
    if (done.count === 0) throw new AppError(404, NOT_ON_LIST);
    await writeAudit(tx, { entity: 'PROFILE_ALLOW', entityId: row.id, action: 'DELETE', actorId: actor.id, meta: { profileId, userId } });
  });
  return listAllows(actor, userId);
};

// ───────────────────────── Live profiles ─────────────────────────

type LiveRow = {
  profileId: string;
  name: string;
  teamId: string | null;
  holder: { userId: string; name: string; isTemporary: boolean } | null;
  since: Date | null;
  openProjects: number;
  openRequests: number;
  /** T-290: open Sales-side tickets on the profile. */
  openTickets: number;
};

const liveRows = async (profiles: { id: string; name: string; salesTeamId: string | null }[]): Promise<LiveRow[]> => {
  const ids = profiles.map((p) => p.id);
  const [counts, holds] = await Promise.all([countsFor(ids, new Date()), openHolds(prisma, ids)]);
  const byProfile = new Map(holds.map((h) => [h.profileId, h]));
  return profiles.map((p) => {
    const h = byProfile.get(p.id);
    const c = counts.get(p.id);
    return {
      profileId: p.id,
      name: p.name,
      teamId: p.salesTeamId,
      holder: h ? { userId: h.userId, name: h.user.fullName, isTemporary: h.isTemporary } : null,
      since: h?.startedAt ?? null,
      openProjects: c?.openProjects ?? 0,
      openRequests: c?.openRequests ?? 0,
      openTickets: c?.openTickets ?? 0,
    };
  });
};

const liveProfileRow = async (profileId: string): Promise<LiveRow> => {
  const p = await prisma.profile.findUniqueOrThrow({ where: { id: profileId }, select: { id: true, name: true, salesTeamId: true } });
  return (await liveRows([p]))[0];
};

/**
 * The Sales teams whose board the person may read: the ones they lead, in any leading position. ADR 0102 §8 took the
 * board from plain members (ADR 0067 had given it). Reading only; every action keeps its own check.
 */
const boardTeams = (actor: Actor, tree: OrgTree): string[] =>
  isWriter(actor) ? [...new Set([...ledTeams(actor, tree), ...memberSalesTeams(actor, tree).filter((t) => leadsTeamOrAbove(actor, tree, t))])] : [];

/** May open the Profiles board: a Sales team's Lead, a Sales Manager above it, Super Admin; not a plain member (ADR 0102 §8). */
export const canSeeProfilesBoard = (actor: Actor, tree: OrgTree): boolean => boardTeams(actor, tree).length > 0;

/**
 * The Profiles board (ADR 0067): for the caller's Sales teams (one team with `teamId`), each active profile with
 * holder, since, counts and station, and each team's members with their open shift. `can` on a profile says which
 * actions the caller may use now; it mirrors the checks of the action routes, which still decide.
 */
export const liveProfiles = async (actor: Actor, teamId?: string) => {
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const tree = await getOrgTree();
  const visible = boardTeams(actor, tree);
  if (teamId && !visible.includes(teamId)) throw new AppError(403, FORBIDDEN);
  const teams = teamId ? [teamId] : visible;
  if (teams.length === 0) throw new AppError(403, FORBIDDEN);
  const holdTeams = isWriter(actor) ? memberSalesTeams(actor, tree) : [];
  const [profiles, members, units, allows, session] = await Promise.all([
    prisma.profile.findMany({
      where: { isActive: true, salesTeamId: { in: teams } },
      select: { id: true, name: true, salesTeamId: true, station: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    }),
    prisma.membership.findMany({
      where: { unitId: { in: teams }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
      select: {
        unitId: true,
        position: true,
        user: {
          select: {
            id: true,
            fullName: true,
            shiftSessions: { where: { endedAt: null }, select: { startedAt: true, plannedEndAt: true, shift: { select: { name: true } } }, take: 1 },
          },
        },
      },
      orderBy: { user: { fullName: 'asc' } },
    }),
    prisma.orgUnit.findMany({ where: { id: { in: teams } }, select: { id: true, name: true } }),
    holdTeams.length > 0 ? prisma.profileAllow.findMany({ where: { userId: actor.id }, select: { profileId: true } }) : [],
    holdTeams.length > 0 ? openSession(actor.id) : null,
  ]);
  const teamName = new Map(units.map((u) => [u.id, u.name]));
  const stationOf = new Map(profiles.map((p) => [p.id, p.station]));
  const allowed = new Set(allows.map((a) => a.profileId));
  const rows = await liveRows(profiles);
  // T-332: waiting on Sales for every row; the Lead's extra fields only on the teams the caller leads.
  const cover = await leadCover(teams.filter((t) => leadsSalesTeam(actor, tree, t)), profiles);
  return {
    viewer: { userId: actor.id, canHold: holdTeams.length > 0, onShift: !!session },
    teams: teams.map((t) => ({
      teamId: t,
      name: teamName.get(t) ?? '',
      leads: leadsSalesTeam(actor, tree, t),
      members: members
        .filter((m) => m.unitId === t)
        .map((m) => {
          const s = m.user.shiftSessions[0];
          return {
            userId: m.user.id,
            name: m.user.fullName,
            position: m.position,
            onShift: !!s,
            shift: s ? { name: s.shift.name, startedAt: s.startedAt, plannedEndAt: s.plannedEndAt } : null,
            ...cover.member(t, m.user.id),
          };
        }),
    })),
    profiles: rows.map((r) => {
      const lead = leadsSalesTeam(actor, tree, r.teamId);
      const mine = r.holder?.userId === actor.id;
      const mayHold = !!r.teamId && holdTeams.includes(r.teamId) && (allowed.size === 0 || allowed.has(r.profileId));
      const station = stationOf.get(r.profileId) ?? null;
      return {
        ...r,
        // T-332: a member reads the work counts only of a profile they hold; for the rest, waiting on Sales is enough.
        // ADR 0077 (client, 2026-12-10): every member also sees how many tickets are open on each profile, to decide what to take over.
        ...(lead || mine ? {} : { openProjects: 0, openRequests: 0 }),
        ...cover.profile(r),
        stationId: station?.id ?? null,
        stationName: station?.name ?? null,
        can: {
          // Take and Take over need an open shift; off shift the person starts from Start shift (ADR 0064).
          take: mayHold && !mine && !!session,
          release: !!r.holder && (lead || (mine && holdTeams.length > 0)),
          give: lead,
          temporary: lead && !r.holder,
        },
      };
    }),
  };
};

// ───────────────────────── Nobody holding (T-278) ─────────────────────────

/** The Lead's Home list: profiles of the teams the caller leads with open projects and nobody holding them. */
export const nobodyHolding = async (actor: Actor) => {
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const teams = ledTeams(actor, await getOrgTree());
  if (teams.length === 0) throw new AppError(403, FORBIDDEN);
  const rows = await nobodyHoldingProfiles(teams);
  return { profiles: rows.map((p) => ({ profileId: p.id, name: p.name, teamId: p.salesTeamId, openProjects: p._count.projects })) };
};
