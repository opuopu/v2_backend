import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { dhakaMinutes, runningFor } from './shift.service';
import { freeSinceFor, needsSomeoneKey, salesWaitingFor } from './shiftCover.service';
import { autoEndSession } from './shiftSession.service';

// T-278 / ADR 0060 §5.2: the minute job. (a) A session still open at its planned end (shift end time) is ended as
// AUTO_SHIFT_END. (b) 30 minutes into a running shift, each team profile with open projects and nobody holding it
// alerts the team's Lead once per profile per shift. (c) T-332 / ADR 0069 §2: a free profile with threads waiting on
// Sales for 30 minutes sends one urgent notice to the team's Lead and to every team member on shift, once per free spell. Both steps are safe when two workers run the same minute.

// 2026-12-08 (client): profiles are released when the shift time ends; someone takes them again or takes over before.
export const AUTO_RELEASE_AFTER_MIN = 0;
export const NOBODY_ALERT_AFTER_MIN = 30;
const MINUTE = 60_000;
/** The dedupe row outlives the shift; the rate-limit cleanup removes it after this. */
const DEDUPE_KEEP_MS = 2 * 24 * 60 * MINUTE;

export const nobodyHoldingText = (profile: string) => `Nobody holding: ${profile}`;
export const nobodyAlertBody = (profile: string, shift: string) => `Nobody has taken ${profile} 30 minutes into the ${shift} shift.`;
export const NOBODY_PUSH_TITLE = 'Nobody holding';

/** Active profiles of active Sales teams (all, or the given teams) with open projects and no open hold. */
export const nobodyHoldingProfiles = (teamIds?: string[]) =>
  prisma.profile.findMany({
    where: {
      isActive: true,
      salesTeamId: teamIds ? { in: teamIds } : { not: null },
      salesTeam: { isActive: true },
      projects: { some: { workOpen: true } },
      holds: { none: { endedAt: null } },
    },
    select: { id: true, name: true, salesTeamId: true, _count: { select: { projects: { where: { workOpen: true } } } } },
    orderBy: { name: 'asc' },
  });

/** (a) Ends every session whose planned end was 30 or more minutes ago. Returns how many it ended. */
export const autoReleaseSessions = async (now: Date): Promise<number> => {
  const due = await prisma.shiftSession.findMany({
    where: { endedAt: null, plannedEndAt: { lte: new Date(now.getTime() - AUTO_RELEASE_AFTER_MIN * MINUTE) } },
    select: { id: true, userId: true },
    orderBy: { plannedEndAt: 'asc' },
  });
  let ended = 0;
  for (const s of due) if (await autoEndSession(s, now)) ended += 1;
  return ended;
};

/** Running shifts that started 30 or more minutes ago, each with the minute it started (overnight shifts included). */
const shiftsPastAlertMark = async (now: Date) => {
  const shifts = await prisma.shift.findMany({ where: { isActive: true }, select: { id: true, name: true, startTime: true, endTime: true } });
  const nowMin = dhakaMinutes(now);
  const minuteNow = Math.floor(now.getTime() / MINUTE) * MINUTE;
  const out: { id: string; name: string; startedAt: Date }[] = [];
  for (const s of shifts) {
    const since = runningFor(s, nowMin);
    if (since !== null && since >= NOBODY_ALERT_AFTER_MIN) out.push({ id: s.id, name: s.name, startedAt: new Date(minuteNow - since * MINUTE) });
  }
  return out;
};

/** (b) Sends the Nobody holding alerts due now (all Sales teams, or only `teamIds`). Returns how many profile alerts it sent. */
export const nobodyHoldingAlerts = async (now: Date, teamIds?: string[]): Promise<number> => {
  const shifts = await shiftsPastAlertMark(now);
  if (shifts.length === 0) return 0;
  const profiles = await nobodyHoldingProfiles(teamIds);
  if (profiles.length === 0) return 0;
  const teams = [...new Set(profiles.map((p) => p.salesTeamId!))];
  const leads = await prisma.membership.findMany({
    where: { unitId: { in: teams }, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { unitId: true, userId: true },
  });
  let sentCount = 0;
  for (const shift of shifts) {
    for (const p of profiles) {
      const to = leads.filter((l) => l.unitId === p.salesTeamId).map((l) => l.userId);
      if (to.length === 0) continue;
      // The dedupe key is claimed in the same transaction as the notice, so a second worker or run skips it.
      const key = `nobody-holding:${p.id}:${shift.id}:${shift.startedAt.toISOString()}`;
      const sent = await prisma.$transaction(async (tx) => {
        const claimed = await tx.rateLimitCounter.createMany({
          data: [{ key, count: 1, resetAt: new Date(shift.startedAt.getTime() + DEDUPE_KEEP_MS) }],
          skipDuplicates: true,
        });
        if (claimed.count === 0) return null;
        const text = nobodyHoldingText(p.name);
        return notify(
          tx,
          to,
          NOTIFICATION_TYPE.NOBODY_HOLDING,
          { profileId: p.id, profileName: p.name, teamId: p.salesTeamId, shiftId: shift.id, shiftName: shift.name, text, title: NOBODY_PUSH_TITLE },
          { push: { userIds: to, notice: { title: NOBODY_PUSH_TITLE, body: nobodyAlertBody(p.name, shift.name), tag: `nobody-${p.id}`, url: '/', type: NOTIFICATION_TYPE.NOBODY_HOLDING } }, eventType: 'sla.alert' },
        );
      });
      if (!sent) continue;
      await sent.publish();
      sentCount += 1;
    }
  }
  return sentCount;
};

export const NEEDS_SOMEONE_AFTER_MIN = 30;
export const NEEDS_SOMEONE_TITLE = 'Needs someone';
export const needsSomeoneText = (profile: string, waiting: number) => `${profile} is free with ${waiting} waiting on Sales`;
/** ADR 0102 §8: a plain member is told that a profile waits, never which one. */
export const needsSomeonePlainText = (waiting: number) => `A free profile has ${waiting} waiting on Sales. Ask your Lead which one to take.`;
/** The claim is kept this long, so a long free spell does not alert twice. */
const SPELL_KEEP_MS = 30 * 24 * 60 * MINUTE;

/**
 * (c) A free profile whose threads have waited on Sales for 30 minutes, free all that time: one urgent notice to the
 * team's Lead and the team members on shift now. Once per free spell: the claim key carries the moment the profile
 * became free, so it fires again only after someone held it and let go. Leaders get the profile's name; a plain member's
 * notice carries neither its name nor its id (ADR 0102 §8). Returns how many profile alerts it sent.
 */
export const needsSomeoneAlerts = async (now: Date, teamIds?: string[]): Promise<number> => {
  const profiles = await prisma.profile.findMany({
    where: { isActive: true, salesTeamId: teamIds ? { in: teamIds } : { not: null }, salesTeam: { isActive: true }, holds: { none: { endedAt: null } } },
    select: { id: true, name: true, salesTeamId: true },
    orderBy: { name: 'asc' },
  });
  if (profiles.length === 0) return 0;
  const ids = profiles.map((p) => p.id);
  const waiting = await salesWaitingFor(ids);
  const due = profiles.filter((p) => (waiting.get(p.id)?.waiting ?? 0) > 0);
  if (due.length === 0) return 0;
  const freeSince = await freeSinceFor(due.map((p) => p.id));
  const teams = [...new Set(due.map((p) => p.salesTeamId!))];
  const people = await prisma.membership.findMany({
    where: {
      unitId: { in: teams },
      user: { accountStatus: 'ACTIVE', deletedAt: null },
      OR: [{ position: 'HEAD' }, { user: { shiftSessions: { some: { endedAt: null } } } }],
    },
    select: { unitId: true, userId: true, position: true },
  });
  const mark = now.getTime() - NEEDS_SOMEONE_AFTER_MIN * MINUTE;
  let sentCount = 0;
  for (const p of due) {
    const w = waiting.get(p.id)!;
    const since = freeSince.get(p.id) ?? null;
    // Both must be 30 minutes old: the wait, and the profile being free.
    if (!w.oldestWaitAt || w.oldestWaitAt.getTime() > mark || (since && since.getTime() > mark)) continue;
    const team = people.filter((m) => m.unitId === p.salesTeamId);
    const leaders = team.filter((m) => m.position !== 'MEMBER').map((m) => m.userId);
    const members = team.filter((m) => m.position === 'MEMBER').map((m) => m.userId);
    if (team.length === 0) continue;
    const key = needsSomeoneKey(p.id, since);
    const sent = await prisma.$transaction(async (tx) => {
      const claimed = await tx.rateLimitCounter.createMany({ data: [{ key, count: 1, resetAt: new Date(now.getTime() + SPELL_KEEP_MS) }], skipDuplicates: true });
      if (claimed.count === 0) return null;
      const type = NOTIFICATION_TYPE.NOBODY_HOLDING;
      const shared = { teamId: p.salesTeamId, waiting: w.waiting, oldestWaitAt: w.oldestWaitAt, reason: 'NEEDS_SOMEONE', title: NEEDS_SOMEONE_TITLE };
      const out: { publish: () => Promise<void> }[] = [];
      if (leaders.length > 0) {
        const text = needsSomeoneText(p.name, w.waiting);
        out.push(
          await notify(
            tx,
            leaders,
            type,
            { ...shared, profileId: p.id, profileName: p.name, text },
            { push: { userIds: leaders, notice: { title: NEEDS_SOMEONE_TITLE, body: text, tag: `needs-someone-${p.id}`, url: '/live-profiles', type } }, eventType: 'sla.alert' },
          ),
        );
      }
      if (members.length > 0) {
        const text = needsSomeonePlainText(w.waiting);
        out.push(
          await notify(
            tx,
            members,
            type,
            { ...shared, text },
            { push: { userIds: members, notice: { title: NEEDS_SOMEONE_TITLE, body: text, tag: 'needs-someone', url: '/my-work', type } }, eventType: 'sla.alert' },
          ),
        );
      }
      return out;
    });
    if (!sent) continue;
    for (const n of sent) await n.publish();
    sentCount += 1;
  }
  return sentCount;
};

/** The minute job: auto release first, so a profile it frees is counted as nobody holding on the same run. */
export const runShiftMinuteJob = async (now: Date = new Date()): Promise<{ released: number; alerts: number; needsSomeone: number }> => {
  const released = await autoReleaseSessions(now);
  const alerts = await nobodyHoldingAlerts(now);
  const needsSomeone = await needsSomeoneAlerts(now);
  return { released, alerts, needsSomeone };
};
