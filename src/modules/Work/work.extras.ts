import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { afterKey, decodeCursor, encodeCursor, phasedPage } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { checkIssueFiles, ISSUE_FILE_NEEDED, issueFilesSelect, presentFiles, saveIssueFiles } from '../Issue/issue.files';
import { statusChoices } from '../Issue/issue.service';
import { canSeeOffPortal, noOffPortal, offPortalExtras, offPortalWhere } from '../Issue/issue.offportal';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { isWriter } from '../../authz/rules';
import { actingSide, isBdtProject, canSetRecordingLink, projectTeamIds, projectWhere, workFilterWhere, workScope } from './work.access';
import { logEvent } from './work.actions';
import { BDT_MESSAGES_ONLY } from './work.constant';
import { noticeProjectSelect, workNotice } from './work.notify';
import { getProject, loadProject, sidesOf, type ProjectRow } from './work.service';
import { keepNotHeld } from './work.holding';
import { SIDE_PAGE, type FilterQuery, type IssueRaiseBody, type MeetingChangeBody, type MeetingCreateBody, type SidePage } from './work.validation';

// ADR 0033: Sales raises issues and schedules client meetings from the project; both leave a note in the
// project's history. The Issues and Meetings pages read from here.

export const REASON_LABEL = {
  LONG_NO_UPDATE: 'Long time no update',
  CLIENT_MAY_CANCEL: 'Client may cancel',
  CLIENT_UNHAPPY: 'Client is unhappy',
  DEADLINE_AT_RISK: 'Deadline at risk',
  CUSTOM: 'Custom',
} as const;

const SALES_ONLY = 'Only Sales can do this';
const CHANGE_MEETING = 'A viewer cannot change a meeting';
const OPEN = ['OPEN', 'WIP', 'DISPUTE'] as const;
export const REMINDER_MS = 30 * 60 * 1000;
/** ADR 0103: the second, last reminder. */
export const LAST_REMINDER_MS = 10 * 60 * 1000;
const person = { select: { id: true, fullName: true } } as const;

const requireSales = (actor: Actor, tree: OrgTree, p: ProjectRow) => {
  if (actingSide(actor, workScope(actor, tree), sidesOf(p)) !== 'SALES') throw new AppError(403, SALES_ONLY);
};

// ───────────────────────── Issues ─────────────────────────

/** Sales raises an issue; so may the Operation Manager of the project's team (the flow after it is the same). */
const requireIssueRaiser = (actor: Actor, tree: OrgTree, p: ProjectRow) => {
  const scope = workScope(actor, tree);
  if (actingSide(actor, scope, sidesOf(p)) === 'SALES') return;
  if (projectTeamIds(sidesOf(p)).some((t) => scope.opsManagedTeams.has(t))) return;
  throw new AppError(403, SALES_ONLY);
};

export const raiseIssue = async (actor: Actor, tree: OrgTree, projectId: string, body: IssueRaiseBody) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  requireIssueRaiser(actor, tree, p);
  if (isBdtProject(scope, sidesOf(p))) throw new AppError(400, BDT_MESSAGES_ONLY);
  const remarks = body.remarks ? stripTags(body.remarks).trim() : '';
  if (body.reason === 'CUSTOM' && !remarks) throw new AppError(400, 'Write remarks for a custom reason');
  const full = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { serviceLineId: true, category: true, valueCents: true, instructionUrl: true, currentOrder: { select: { orderNumber: true } } } });
  if (!full.serviceLineId) throw new AppError(409, 'Assign a team to this project before raising an issue');
  if (body.attachments.length === 0) throw new AppError(400, ISSUE_FILE_NEEDED);
  checkIssueFiles(actor.id, body.attachments);
  const now = new Date();

  const { issueId, publish } = await prisma.$transaction(async (tx) => {
    const created = await tx.issueEntry.create({
      data: {
        // The number of the order people are working on now, not the project's first one.
        orderNumber: full.currentOrder?.orderNumber ?? p.orderNumber ?? p.name,
        projectId,
        clientName: p.clientUserId,
        profileName: p.profileName,
        category: full.category,
        instructionUrl: full.instructionUrl,
        valueCents: full.valueCents,
        deadlineAt: p.deadlineAt,
        teamId: p.teamId,
        serviceLineId: full.serviceLineId as string,
        summary: remarks || REASON_LABEL[body.reason],
        reason: body.reason,
        createdById: actor.id,
      },
      select: { id: true },
    });
    await tx.issueActivity.create({ data: { issueId: created.id, type: 'ISSUE_CREATED', actorId: actor.id } });
    await saveIssueFiles(tx, created.id, actor.id, body.attachments);
    await logEvent(tx, { projectId, type: 'ISSUE_RAISED', actorId: actor.id, side: 'SALES', meta: { issueId: created.id, reason: body.reason, remarks: remarks || null } }, now);
    // ADR 0043: everyone active on both sides, the actor excepted.
    const sent = await workNotice(tx, tree, p, { type: NOTIFICATION_TYPE.ISSUE_RAISED, to: ['OPERATION', 'SALES'], fromSide: 'SALES', actorId: actor.id, popup: true, extra: { issueId: created.id, reason: body.reason } }, now);
    return { issueId: created.id, publish: sent.publish };
  });
  await publish();
  return { issueId, project: await getProject(actor, tree, projectId, { peek: true }) };
};

const issueListSelect = {
  id: true,
  reason: true,
  summary: true,
  status: true,
  version: true,
  createdAt: true,
  statusChangedAt: true,
  createdById: true,
  teamId: true,
  serviceLineId: true,
  orderNumber: true,
  // ADR 0128: an issue raised without a project.
  offPortal: true,
  clientName: true,
  members: { select: { userId: true } },
  // The status changes, the newest first. The last note is shown as "what was done" on a resolved issue.
  activities: { where: { type: 'STATUS_CHANGE' }, orderBy: { createdAt: 'desc' }, take: 20, select: { note: true, meta: true, createdAt: true, actor: person } },
  createdBy: person,
  statusChangedBy: person,
  attachments: issueFilesSelect,
  project: {
    select: {
      id: true,
      orderNumber: true,
      name: true,
      totalValueCents: true,
      clientUserId: true,
      profileName: true,
      teamId: true,
      serviceLineId: true,
      salesPersonId: true,
      team: { select: { name: true } },
      profile: { select: { salesTeamId: true, salesTeam: { select: { name: true } }, holds: { where: { endedAt: null }, select: { userId: true } } } },
      assignees: { select: { userId: true } },
      currentOrder: { select: { assigneeId: true, assignees: { select: { userId: true } } } },
      extraTeams: { select: { teamId: true } }, // ADR 0142 follow-up: an extra team's Leader changes the status
    },
  },
} as const;

type CardSource = {
  id: string;
  orderNumber: string | null;
  name: string;
  totalValueCents: bigint | null;
  clientUserId: string;
  profileName: string;
  teamId: string | null;
  team: { name: string } | null;
  profile: { salesTeam: { name: string } | null } | null;
};

/** The project on an issue or meeting card (ADR 0035: name, amountMissing, noTeam). */
const projectCard = (p: CardSource) => ({
  id: p.id,
  orderNumber: p.orderNumber,
  name: p.name,
  amountMissing: p.totalValueCents === null,
  noTeam: p.teamId === null,
  clientName: p.clientUserId,
  profileName: p.profileName,
  operationTeam: p.team?.name ?? null,
  salesTeam: p.profile?.salesTeam?.name ?? null,
});

/** The Issues page: issues on projects the caller sees. Open first, oldest first. */
export const listIssues = async (actor: Actor, tree: OrgTree, filter: 'open' | 'resolved' | 'all', projectId?: string, f: FilterQuery = {}, pg: SidePage = { limit: SIDE_PAGE }, salesTeamId?: string, raised?: { gte?: Date; lt?: Date }) => {
  const scope = workScope(actor, tree);
  const narrow = await workFilterWhere(prisma, scope, f);
  const ofSales: Prisma.ProjectWhereInput[] = salesTeamId ? [{ profile: { salesTeamId } }] : [];
  const onProjects: Prisma.IssueEntryWhereInput = {
    project: { AND: [projectWhere(scope, { followers: false }), narrow, ...ofSales, ...(projectId ? [{ id: projectId }] : [])] },
  };
  // ADR 0128: issues raised without a project join the list unless it is narrowed to a project, profile or Sales team.
  const off = projectId || salesTeamId || f.profileIds?.length || f.salesTeamIds?.length ? null : offPortalWhere(actor, tree, [...(f.teamIds ?? []), ...(f.opsTeamIds ?? [])]);
  const base: Prisma.IssueEntryWhereInput = {
    ...(off ? { OR: [onProjects, off] } : onProjects),
    ...(raised ? { createdAt: raised } : {}),
  };
  const statusWhere: Prisma.IssueEntryWhereInput =
    filter === 'open' ? { status: { in: [...OPEN] } } : filter === 'resolved' ? { status: 'RESOLVED' } : {};
  // ADR 0041: open issues oldest first, then the rest newest first; each group is one phase of the cursor.
  const phases: { where: Prisma.IssueEntryWhereInput; dir: 'asc' | 'desc' }[] = [];
  if (filter !== 'resolved') phases.push({ where: { status: { in: [...OPEN] } }, dir: 'asc' });
  if (filter !== 'open') phases.push({ where: filter === 'resolved' ? { status: 'RESOLVED' } : { status: { notIn: [...OPEN] } }, dir: 'desc' });
  const fetchPhase = (p: number, extra: Prisma.IssueEntryWhereInput, take: number, skip = 0) =>
    prisma.issueEntry.findMany({
      where: { AND: [base, statusWhere, phases[p].where, extra] },
      orderBy: [{ createdAt: phases[p].dir }, { id: phases[p].dir }],
      take,
      skip,
      select: issueListSelect,
    });
  // T-323: a numbered page walks the same phases in the same order, skipping the rows of the pages before it.
  const numbered = async (pageNo: number) => {
    let skip = (pageNo - 1) * pg.limit;
    const rows: Awaited<ReturnType<typeof fetchPhase>> = [];
    for (let p = 0; p < phases.length && rows.length < pg.limit; p++) {
      const inPhase = await prisma.issueEntry.count({ where: { AND: [base, statusWhere, phases[p].where] } });
      if (skip >= inPhase) {
        skip -= inPhase;
        continue;
      }
      rows.push(...(await fetchPhase(p, {}, pg.limit - rows.length, skip)));
      skip = 0;
    }
    return { rows, nextCursor: null };
  };
  const [page, open, resolved, total] = await Promise.all([
    pg.page
      ? numbered(pg.page)
      : phasedPage(
          phases.length,
          decodeCursor(pg.cursor),
          pg.limit,
          (p, c, take) => fetchPhase(p, afterKey('createdAt', phases[p].dir, c) as Prisma.IssueEntryWhereInput, take),
          (r) => ({ t: r.createdAt, id: r.id }),
        ),
    prisma.issueEntry.count({ where: { AND: [base, { status: { in: [...OPEN] } }] } }),
    prisma.issueEntry.count({ where: { AND: [base, { status: 'RESOLVED' }] } }),
    // The rows of the chosen filter, for the page count; the pill counts above stay the whole set.
    pg.page ? prisma.issueEntry.count({ where: { AND: [base, statusWhere] } }) : null,
  ]);
  return {
    counts: { open, resolved },
    nextCursor: page.nextCursor,
    total,
    items: await presentIssueRows(actor, tree, page.rows),
  };
};

type IssueListRow = Prisma.IssueEntryGetPayload<{ select: typeof issueListSelect }>;

/** ADR 0128: one issue as a list row, for the replies of the no-project writes. 404 when the person may not see it. */
export const issueListRow = async (actor: Actor, tree: OrgTree, id: string) => {
  const row = await prisma.issueEntry.findUnique({ where: { id }, select: issueListSelect });
  if (!row || !row.offPortal || !canSeeOffPortal(actor, tree, row)) throw new AppError(404, 'Issue not found');
  return (await presentIssueRows(actor, tree, [row]))[0];
};

const presentIssueRows = async (actor: Actor, tree: OrgTree, rows: IssueListRow[]) => {
  const extras = await offPortalExtras(actor, tree, rows);
  return rows.map((r) => ({
      ...(extras.get(r.id) ?? noOffPortal()),
      id: r.id,
      reason: r.reason,
      reasonLabel: r.reason ? REASON_LABEL[r.reason] : null,
      summary: r.summary,
      status: r.status,
      version: r.version,
      createdAt: r.createdAt,
      raisedBy: r.createdBy,
      resolvedBy: r.status === 'RESOLVED' ? r.statusChangedBy : null,
      resolvedAt: r.status === 'RESOLVED' ? r.statusChangedAt : null,
      resolvedNote: r.status === 'RESOLVED' ? (r.activities[0]?.note ?? null) : null,
      // Who moved it to which status and when, the oldest first.
      statusChanges: r.activities.map((a) => ({ to: (a.meta as { to?: string } | null)?.to ?? null, by: a.actor, at: a.createdAt })).reverse(),
      // The number the issue was raised on; a project with no number stores its name there, which is not a number.
      project: r.project ? { ...projectCard(r.project), orderNumber: r.orderNumber === r.project.name ? r.project.orderNumber : r.orderNumber } : null,
      // ADR 0080: the issue's files; proof ones came with Resolved.
      files: presentFiles(r.attachments),
      statusChoices: statusChoices(actor, tree, r),
      canChangeStatus: statusChoices(actor, tree, r).length > 0,
    }));
};

// ───────────────────────── Meetings ─────────────────────────

const futureTime = (iso: string, now: Date): Date => {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw new AppError(400, 'Pick a date and time');
  if (t.getTime() <= now.getTime()) throw new AppError(400, 'Pick a time in the future');
  return t;
};

/** ADR 0037: meeting notices go to both sides (the actor excluded). */
const tellBothSides = async (tx: Prisma.TransactionClient, tree: OrgTree, p: ProjectRow, type: NotificationType, meetingId: string, when: Date, byId: string, fromSide: 'SALES' | 'OPERATION' = 'SALES') =>
  workNotice(tx, tree, p, { type, to: ['OPERATION', 'SALES'], fromSide, actorId: byId, popup: true, extra: { meetingId, scheduledAt: when.toISOString() } });

export const scheduleMeeting = async (actor: Actor, tree: OrgTree, projectId: string, body: MeetingCreateBody, now: Date = new Date()) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  requireSales(actor, tree, p);
  if (isBdtProject(scope, sidesOf(p))) throw new AppError(400, BDT_MESSAGES_ONLY);
  const when = futureTime(body.scheduledAt, now);
  const note = body.note ? stripTags(body.note).trim() || null : null;
  const { meetingId, publish } = await prisma.$transaction(async (tx) => {
    const m = await tx.updateMeeting.create({ data: { projectId, scheduledAt: when, note, createdById: actor.id }, select: { id: true } });
    await logEvent(tx, { projectId, type: 'MEETING_SCHEDULED', actorId: actor.id, side: 'SALES', meta: { meetingId: m.id, scheduledAt: when.toISOString(), note } }, now);
    const n = await tellBothSides(tx, tree, p, NOTIFICATION_TYPE.MEETING_SCHEDULED, m.id, when, actor.id);
    return { meetingId: m.id, publish: n.publish };
  });
  await publish();
  return { meetingId, project: await getProject(actor, tree, projectId, { peek: true }) };
};

/** ADR 0046, 0077: reschedule or cancel (anyone who sees the project, not a Viewer). Both leave a note and tell both sides. */
export const changeMeeting = async (actor: Actor, tree: OrgTree, meetingId: string, body: MeetingChangeBody, now: Date = new Date()) => {
  const m = await prisma.updateMeeting.findUnique({ where: { id: meetingId }, select: { id: true, projectId: true, cancelledAt: true, scheduledAt: true } });
  if (!m || !m.projectId) throw new AppError(404, 'Meeting not found');
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, m.projectId, { noTeam: true }).catch(keepNotHeld('Meeting not found'));
  const sides = sidesOf(p);
  // ADR 0077: anyone who sees the project (either side) may reschedule or cancel its meetings.
  if (!isWriter(actor)) throw new AppError(403, CHANGE_MEETING);
  // The note is filed under the side the person acts for; an Operation Lead or Manager acts for Operation.
  const side: 'SALES' | 'OPERATION' = sides.salesTeamId && scope.salesTeams.has(sides.salesTeamId) ? 'SALES' : 'OPERATION';
  if (m.cancelledAt) throw new AppError(409, 'This meeting is already cancelled');
  const cancel = 'cancel' in body && body.cancel === true;
  const when = cancel ? m.scheduledAt : futureTime((body as { scheduledAt: string }).scheduledAt, now);
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.updateMeeting.updateMany({
      where: { id: meetingId, cancelledAt: null },
      data: cancel ? { cancelledAt: now } : { scheduledAt: when, reminderSentAt: null, lastReminderSentAt: null },
    });
    if (count !== 1) throw new AppError(409, 'This meeting is already cancelled');
    await logEvent(tx, {
      projectId: p.id,
      type: cancel ? 'MEETING_CANCELLED' : 'MEETING_CHANGED',
      actorId: actor.id,
      side,
      meta: { meetingId, scheduledAt: when.toISOString(), from: m.scheduledAt.toISOString() },
    }, now);
    return (await tellBothSides(tx, tree, p, cancel ? NOTIFICATION_TYPE.MEETING_CANCELLED : NOTIFICATION_TYPE.MEETING_CHANGED, meetingId, when, actor.id, side)).publish;
  });
  await publish();
  return getProject(actor, tree, p.id, { peek: true });
};

/** The Meetings page: Upcoming (soonest first) or Past (latest first), on projects the caller sees. */
export const listMeetings = async (
  actor: Actor,
  tree: OrgTree,
  when: 'upcoming' | 'past',
  f: FilterQuery = {},
  now: Date = new Date(),
  pg: SidePage = { limit: SIDE_PAGE },
  extra: { projectId?: string; from?: string; to?: string } = {},
) => {
  const scope = workScope(actor, tree);
  // T-351: days are Asia/Dhaka (UTC+6), both ends inclusive.
  const DHAKA = '+06:00';
  const at: Prisma.DateTimeFilter = {};
  if (extra.from) at.gte = new Date(`${extra.from}T00:00:00${DHAKA}`);
  if (extra.to) at.lt = new Date(new Date(`${extra.to}T00:00:00${DHAKA}`).getTime() + 86_400_000);
  const base: Prisma.UpdateMeetingWhereInput = {
    cancelledAt: null,
    ...(extra.from || extra.to ? { scheduledAt: at } : {}),
    project: { AND: [projectWhere(scope, { noTeam: true }), await workFilterWhere(prisma, scope, f), ...(extra.projectId ? [{ id: extra.projectId }] : [])] },
  };
  const upcomingWhere = { AND: [base, { scheduledAt: { gte: now } }] };
  const pastWhere = { AND: [base, { scheduledAt: { lt: now } }] };
  const dir = when === 'upcoming' ? 'asc' : 'desc';
  // T-323: a numbered page skips the rows before it; the cursor pages (ADR 0041) continue after the last row sent.
  const cursor = pg.page ? null : decodeCursor(pg.cursor);
  const [found, upcoming, past] = await Promise.all([
    prisma.updateMeeting.findMany({
      where: { AND: [when === 'upcoming' ? upcomingWhere : pastWhere, afterKey('scheduledAt', dir, cursor) as Prisma.UpdateMeetingWhereInput] },
      orderBy: [{ scheduledAt: dir }, { id: dir }],
      skip: pg.page ? (pg.page - 1) * pg.limit : 0,
      take: pg.limit + 1,
      select: {
        id: true,
        scheduledAt: true,
        note: true,
        link: true,
        joinIds: true,
        recordingLink: true,
        createdBy: person,
        project: { select: { id: true, orderNumber: true, name: true, totalValueCents: true, clientUserId: true, profileName: true, teamId: true, team: { select: { name: true } }, profile: { select: { salesTeamId: true, salesTeam: { select: { name: true } } } } } },
      },
    }),
    prisma.updateMeeting.count({ where: upcomingWhere }),
    prisma.updateMeeting.count({ where: pastWhere }),
  ]);
  const rows = found.slice(0, pg.limit);
  const last = rows[rows.length - 1];
  // T-308 / ADR 0061: who joins, by name, with one query for the page.
  const joinIds = [...new Set(rows.flatMap((m) => m.joinIds))];
  const names = new Map(
    (joinIds.length ? await prisma.user.findMany({ where: { id: { in: joinIds } }, select: { id: true, fullName: true } }) : []).map((u) => [u.id, u]),
  );
  return {
    counts: { upcoming, past },
    nextCursor: !pg.page && found.length > pg.limit && last ? encodeCursor({ p: 0, t: last.scheduledAt.toISOString(), id: last.id }) : null,
    total: pg.page ? (when === 'upcoming' ? upcoming : past) : null,
    items: rows.map((m) => ({
      id: m.id,
      scheduledAt: m.scheduledAt,
      note: m.note,
      link: m.link,
      joins: m.joinIds.map((id) => names.get(id)).filter((u): u is { id: string; fullName: string } => !!u),
      scheduledBy: m.createdBy,
      project: m.project ? projectCard(m.project) : null,
      canChange: !!m.project && isWriter(actor),
      // ADR 0092: the recording link, and whether this person (Sales or Super Admin) may set it.
      recordingLink: m.recordingLink,
      canSetRecordingLink: !!m.project && canSetRecordingLink(actor, scope, { salesTeamId: m.project.profile?.salesTeamId ?? null }),
    })),
  };
};

/**
 * Worker job (with the thread reminders): project meetings remind both teams 30 minutes before and again 10 minutes
 * before (ADR 0103). A meeting set less than 10 minutes ahead gets the last reminder only.
 */
export const sendProjectMeetingReminders = async (now: Date = new Date()): Promise<number> => {
  const due = await prisma.updateMeeting.findMany({
    where: {
      projectId: { not: null },
      cancelledAt: null,
      OR: [
        { reminderSentAt: null, scheduledAt: { gt: now, lte: new Date(now.getTime() + REMINDER_MS) } },
        { lastReminderSentAt: null, scheduledAt: { gt: now, lte: new Date(now.getTime() + LAST_REMINDER_MS) } },
      ],
    },
    select: { id: true, scheduledAt: true, createdById: true, project: { select: noticeProjectSelect } },
    take: 500,
  });
  if (due.length === 0) return 0;
  const tree = await getOrgTree();
  let sent = 0;
  for (const m of due) {
    if (!m.project) continue;
    const p = m.project;
    const last = m.scheduledAt.getTime() - now.getTime() <= LAST_REMINDER_MS;
    const publish = await prisma.$transaction(async (tx) => {
      const { count } = await tx.updateMeeting.updateMany({
        where: { id: m.id, scheduledAt: m.scheduledAt, cancelledAt: null, ...(last ? { lastReminderSentAt: null } : { reminderSentAt: null }) },
        data: last ? { reminderSentAt: now, lastReminderSentAt: now } : { reminderSentAt: now },
      });
      if (count !== 1) return null;
      const n = await workNotice(tx, tree, p, {
        type: NOTIFICATION_TYPE.MEETING_REMINDER,
        to: ['OPERATION', 'SALES'],
        fromSide: null,
        actorId: null,
        popup: true,
        extra: { meetingId: m.id, scheduledAt: m.scheduledAt.toISOString(), byId: m.createdById, minutes: last ? 10 : 30 },
      }, now);
      return n.publish;
    });
    if (!publish) continue;
    sent += 1;
    await publish();
  }
  return sent;
};
