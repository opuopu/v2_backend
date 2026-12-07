import { z } from 'zod';
import { canAssignInTeam } from '../Work/work.assign';
import type { Actor, OrgTree } from '../../authz/types';
import { isWriter } from '../../authz/rules';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { awayBackupsOf, dhakaDay, leadBackupsOf, opsLeadsOf } from '../Ticket/ticket.owner';

// T-297 / ADR 0060 §1.4, §4: the Lead's backup and Off today.
//
// Backup: the Lead (Head of an Ops team) names a team member and away dates (Asia/Dhaka, inclusive). While a row
// covers today, ticket.owner.ts routes new orders, "not assigned" and QC to the backup. With no row the team's Deputy
// is "the Lead's backup" for escalations. The Lead, an Operation Manager above the team or Super Admin may manage it.
//
// Off today: the team's Lead (or the backup standing in today) marks a member off for a day. One row per member and
// day; clearing deletes it. It only labels the assign list and never blocks an assign. A new day has no mark.

export const NOT_ALLOWED = 'Only the Lead of this team can do this.';
export const NO_LEAD = 'This team has no Lead yet.';
export const NOT_IN_TEAM = 'Pick someone from this team.';
export const NOT_SELF = 'Pick someone other than the Lead.';
export const BAD_DATES = '"Away to" must be on or after "Away from".';
export const PAST_DATES = 'Away dates cannot end in the past.';
export const PAST_DAY = 'Pick today or a later day.';
export const OVERLAP = 'These dates overlap another backup. Remove it first.';
export const BACKUP_NOT_FOUND = 'Backup not found';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const dayString = z
  .string()
  .regex(DAY_RE, 'Use YYYY-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00.000Z`)) && new Date(`${s}T00:00:00.000Z`).toISOString().startsWith(s), 'Not a real date');
const toDay = (s: string) => new Date(`${s}T00:00:00.000Z`);
const dayText = (d: Date) => d.toISOString().slice(0, 10);

export const backupBodySchema = z.object({ backupUserId: z.string().uuid(), awayFrom: dayString, awayTo: dayString }).strict();
export const offTodayBodySchema = z.object({ off: z.boolean(), day: dayString.optional() }).strict();

const activeUser = { accountStatus: 'ACTIVE' as const, deletedAt: null };

const isMember = async (teamId: string, userId: string) =>
  !!(await prisma.membership.findFirst({ where: { unitId: teamId, userId, user: activeUser }, select: { userId: true } }));

/** The Lead, an Operation Manager above the team, or Super Admin. Same rule as assigning (T-292). */
const requireManager = (actor: Actor, tree: OrgTree, teamId: string) => {
  if (!canAssignInTeam(actor, tree, teamId)) throw new AppError(403, NOT_ALLOWED);
};

/** True when `userId` is standing in for the Lead of `teamId` today (a backup row covers today). */
export const isAwayBackupToday = async (userId: string, teamId: string, now: Date = new Date()): Promise<boolean> =>
  (await awayBackupsOf(prisma, [teamId], now)).get(teamId)?.id === userId;

/** The team's Head, or the backup standing in today. Off today is theirs only. */
const requireLeadOrStandIn = async (actor: Actor, tree: OrgTree, teamId: string, now: Date) => {
  if (!isWriter(actor)) throw new AppError(403, NOT_ALLOWED);
  const isHead = actor.memberships.some((m) => m.unitId === teamId && m.position === 'HEAD');
  if (isHead && canAssignInTeam(actor, tree, teamId)) return;
  if (await isAwayBackupToday(actor.id, teamId, now)) return;
  throw new AppError(403, NOT_ALLOWED);
};

const backupSelect = {
  id: true,
  teamId: true,
  awayFrom: true,
  awayTo: true,
  createdAt: true,
  lead: { select: { id: true, fullName: true } },
  backupUser: { select: { id: true, fullName: true } },
} as const;

type BackupRow = { id: string; teamId: string; awayFrom: Date; awayTo: Date; createdAt: Date; lead: { id: string; fullName: string }; backupUser: { id: string; fullName: string } };
const shape = (r: BackupRow, today: Date) => ({
  id: r.id,
  teamId: r.teamId,
  lead: { id: r.lead.id, name: r.lead.fullName },
  backup: { id: r.backupUser.id, name: r.backupUser.fullName },
  awayFrom: dayText(r.awayFrom),
  awayTo: dayText(r.awayTo),
  coversToday: r.awayFrom <= today && r.awayTo >= today,
  createdAt: r.createdAt,
});

/** The team's current and future away dates, and who covers today. */
export const listBackups = async (actor: Actor, tree: OrgTree, teamId: string, now: Date = new Date()) => {
  requireManager(actor, tree, teamId);
  const today = dhakaDay(now);
  const [rows, leads, backups] = await Promise.all([
    prisma.leadBackup.findMany({ where: { teamId, awayTo: { gte: today } }, select: backupSelect, orderBy: [{ awayFrom: 'asc' }, { createdAt: 'asc' }] }),
    opsLeadsOf(prisma, [teamId], now),
    leadBackupsOf(prisma, [teamId], now),
  ]);
  const deputy = await prisma.membership.findFirst({
    where: { unitId: teamId, position: 'DEPUTY', user: activeUser },
    select: { user: { select: { id: true, fullName: true } } },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  });
  const head = await prisma.membership.findFirst({
    where: { unitId: teamId, position: 'HEAD', user: activeUser },
    select: { user: { select: { id: true, fullName: true } } },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  });
  const p = (x: { id: string; fullName: string } | null | undefined) => (x ? { id: x.id, name: x.fullName } : null);
  const items = rows.map((r) => shape(r, today));
  return {
    teamId,
    lead: p(head?.user),
    deputy: p(deputy?.user),
    /** Who gets new orders and QC today (the backup while the Lead is away, else the Lead). */
    routingToday: p(leads.get(teamId)),
    /** Who "the Lead's backup" escalations go to today. */
    backupToday: p(backups.get(teamId)),
    items,
    line: items.length === 0 ? 'No away dates set. Your Deputy covers by default.' : null,
  };
};

/** Save a backup and away dates. */
export const saveBackup = async (actor: Actor, tree: OrgTree, teamId: string, raw: unknown, now: Date = new Date()) => {
  requireManager(actor, tree, teamId);
  const body = backupBodySchema.parse(raw);
  const from = toDay(body.awayFrom);
  const to = toDay(body.awayTo);
  if (to < from) throw new AppError(400, BAD_DATES);
  if (to < dhakaDay(now)) throw new AppError(400, PAST_DATES);
  const head = await prisma.membership.findFirst({
    where: { unitId: teamId, position: 'HEAD', user: activeUser },
    select: { userId: true },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  });
  if (!head) throw new AppError(409, NO_LEAD);
  if (body.backupUserId === head.userId) throw new AppError(400, NOT_SELF);
  if (!(await isMember(teamId, body.backupUserId))) throw new AppError(400, NOT_IN_TEAM);

  const row = await prisma.$transaction(async (tx) => {
    const clash = await tx.leadBackup.findFirst({ where: { teamId, awayFrom: { lte: to }, awayTo: { gte: from } }, select: { id: true } });
    if (clash) throw new AppError(409, OVERLAP);
    const created = await tx.leadBackup.create({
      data: { teamId, leadId: head.userId, backupUserId: body.backupUserId, awayFrom: from, awayTo: to, createdById: actor.id },
      select: backupSelect,
    });
    await writeAudit(tx, {
      entity: 'LEAD_BACKUP',
      entityId: created.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { teamId, leadId: head.userId, backupUserId: body.backupUserId, awayFrom: body.awayFrom, awayTo: body.awayTo },
    });
    return created;
  });
  return { ...shape(row, dhakaDay(now)), message: `${row.backupUser.fullName} covers ${body.awayFrom} to ${body.awayTo}.` };
};

/** Remove a backup row. Its rights end at once. */
export const removeBackup = async (actor: Actor, tree: OrgTree, teamId: string, id: string) => {
  requireManager(actor, tree, teamId);
  await prisma.$transaction(async (tx) => {
    const row = await tx.leadBackup.findFirst({ where: { id, teamId }, select: { id: true, leadId: true, backupUserId: true, awayFrom: true, awayTo: true } });
    if (!row) throw new AppError(404, BACKUP_NOT_FOUND);
    await tx.leadBackup.delete({ where: { id } });
    await writeAudit(tx, {
      entity: 'LEAD_BACKUP',
      entityId: id,
      action: 'DELETE',
      actorId: actor.id,
      changes: { teamId, leadId: row.leadId, backupUserId: row.backupUserId, awayFrom: dayText(row.awayFrom), awayTo: dayText(row.awayTo) },
    });
  });
  return { id, message: 'Backup removed.' };
};

/** For the banner: the teams the caller stands in for today. */
export const myBackupToday = async (actor: Actor, now: Date = new Date()) => {
  const today = dhakaDay(now);
  const rows = await prisma.leadBackup.findMany({
    where: { backupUserId: actor.id, awayFrom: { lte: today }, awayTo: { gte: today } },
    select: { teamId: true, awayTo: true, team: { select: { name: true } }, lead: { select: { fullName: true } } },
  });
  const teams: { teamId: string; teamName: string; leadName: string; awayTo: string }[] = [];
  for (const r of rows) {
    if (teams.some((t) => t.teamId === r.teamId)) continue;
    if (!(await isAwayBackupToday(actor.id, r.teamId, now))) continue;
    teams.push({ teamId: r.teamId, teamName: r.team.name, leadName: r.lead.fullName, awayTo: dayText(r.awayTo) });
  }
  return { isBackup: teams.length > 0, teams };
};

/** Members of the team marked off on the day (today by default). */
export const listOffToday = async (actor: Actor, tree: OrgTree, teamId: string, now: Date = new Date()) => {
  if (!canAssignInTeam(actor, tree, teamId) && !(isWriter(actor) && (await isAwayBackupToday(actor.id, teamId, now)))) throw new AppError(403, NOT_ALLOWED);
  const day = dhakaDay(now);
  const members = (await prisma.membership.findMany({ where: { unitId: teamId }, select: { userId: true } })).map((m) => m.userId);
  const rows = members.length ? await prisma.opsOffDay.findMany({ where: { userId: { in: members }, day }, select: { userId: true } }) : [];
  return { teamId, day: dayText(day), userIds: rows.map((r) => r.userId) };
};

/** Set or clear Off today for a member. Idempotent: setting twice keeps one row, clearing an absent mark is a no-op. */
export const setOffToday = async (actor: Actor, tree: OrgTree, teamId: string, userId: string, raw: unknown, now: Date = new Date()) => {
  await requireLeadOrStandIn(actor, tree, teamId, now);
  const body = offTodayBodySchema.parse(raw);
  const today = dhakaDay(now);
  const day = body.day ? toDay(body.day) : today;
  if (day < today) throw new AppError(400, PAST_DAY);
  if (!(await isMember(teamId, userId))) throw new AppError(400, NOT_IN_TEAM);

  const changed = await prisma.$transaction(async (tx) => {
    const existing = await tx.opsOffDay.findUnique({ where: { userId_day: { userId, day } }, select: { id: true } });
    if (body.off) {
      if (existing) return false;
      const row = await tx.opsOffDay.create({ data: { userId, day, setById: actor.id }, select: { id: true } });
      await writeAudit(tx, { entity: 'OPS_OFF_DAY', entityId: row.id, action: 'CREATE', actorId: actor.id, changes: { teamId, userId, day: dayText(day) } });
      return true;
    }
    if (!existing) return false;
    await tx.opsOffDay.delete({ where: { id: existing.id } });
    await writeAudit(tx, { entity: 'OPS_OFF_DAY', entityId: existing.id, action: 'DELETE', actorId: actor.id, changes: { teamId, userId, day: dayText(day) } });
    return true;
  });
  return { teamId, userId, day: dayText(day), off: body.off, changed, message: body.off ? 'Marked Off today.' : 'Off today cleared.' };
};
