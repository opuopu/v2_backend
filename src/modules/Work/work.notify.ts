import type { Prisma } from '../../../generated/prisma/client';
import { linesOfCategory } from './work.lines';
import { ancestorsOf } from '../../authz/rules';
import type { OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { DELIVERY, isEscalationType, leadSoundOnAmong, type Delivery } from '../Notification/notification.delivery';
import { queueFanout } from '../Notification/notification.fanout';
import { notify } from '../Notification/notification.service';
import { awayBackupsOf, leadBackupsOf, opsLeadsOf } from '../Ticket/ticket.owner';
import { bdtTeamOf, sidePeopleIds, type Side } from './work.access';
import { TICKET_KINDS } from './work.constant';

// ADR 0037: one place that decides who hears about a My Work event and what the small payload says.
// The stored notification row is the bell entry; notify() publishes it live after the commit.

type Tx = Prisma.TransactionClient;

/** The fields of a project this needs; ProjectRow and the job's own selects both fit. */
export type NoticeProject = {
  id: string;
  name: string;
  orderNumber: string | null;
  clientUserId: string;
  teamId: string | null;
  /** T-281: the profile whose current holder hears Ops actions; looked up by project id when left out. */
  profileId?: string | null;
  /** ADR 0106: the sheet's category; tells whose Managers a project without a team waits for. Looked up when left out. */
  category?: string | null;
  team?: { name: string } | null;
  profile?: { salesTeamId: string | null; salesTeam?: { name: string } | null } | null;
  /** ADR 0142: the project's extra Operation teams; looked up by project id when left out. */
  extraTeamIds?: string[];
};

/** ADR 0142: the project's extra Operation teams (never the main team). Empty while it has no main team. */
export const extraTeamIdsOf = async (db: Tx, p: NoticeProject): Promise<string[]> => {
  if (!p.teamId) return [];
  const ids = p.extraTeamIds ?? (await db.projectExtraTeam.findMany({ where: { projectId: p.id }, orderBy: { createdAt: 'asc' }, select: { teamId: true } })).map((r) => r.teamId);
  return ids.filter((t) => t !== p.teamId);
};

/** The main team alone, as before ADR 0142, unless the project has extra Operation teams. */
const teamUnitWhere = async (db: Tx, p: NoticeProject, teamId: string): Promise<string | { in: string[] }> => {
  const extras = await extraTeamIdsOf(db, p);
  return extras.length ? { in: [teamId, ...extras] } : teamId;
};

export const sideTeamId = (p: NoticeProject, side: Side): string | null =>
  side === 'OPERATION' ? p.teamId : (p.profile?.salesTeamId ?? null);

const sideTeamName = (p: NoticeProject, side: Side | null): string | null =>
  side === 'OPERATION' ? (p.team?.name ?? null) : side === 'SALES' ? (p.profile?.salesTeam?.name ?? null) : null;

const POST_LINE: Record<string, string> = {
  CLIENT_MESSAGE: 'New client message',
  CLIENT_WANTS_UPDATE: 'Client wants an update',
  WORK_UPDATE: 'New work update',
  ASK_FEEDBACK: 'Feedback asked',
};

/** T-308 (v4 wording, Notifications): the first words of a post, for "<what> on <client>: <first words>". */
const FIRST_WORDS = 60;
const firstWords = (t: string | null | undefined): string => {
  const s = (t ?? '').replace(/\s+/g, ' ').trim();
  return s.length > FIRST_WORDS ? `${s.slice(0, FIRST_WORDS - 1)}…` : s;
};

/** T-308: "3 Dec, 10:00 PM" in Asia/Dhaka, the portal's time zone. */
export const meetingWhen = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Dhaka' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Dhaka' });
  return `${day}, ${time}`;
};

/** T-308: the bell lines of the v4 Client issue, Meeting and Daily log posts; null for the other kinds. */
const v4Line = (v: { kind?: string; client: string; preview?: string | null; scheduledAt?: string | null; progress?: number | null }): string | null => {
  switch (v.kind) {
    case 'CLIENT_ISSUE': {
      const words = firstWords(v.preview);
      return `Client issue on ${v.client}${words ? `: ${words}` : ''}`;
    }
    case 'MEETING':
      return `Meeting on ${v.client}${v.scheduledAt ? ` · ${meetingWhen(v.scheduledAt)}` : ''}`;
    case 'DAILY_LOG':
      return `Daily log on ${v.client}${typeof v.progress === 'number' ? ` · ${v.progress}%` : ''}`;
    default:
      return null;
  }
};

/** T-308: the push titles of the same posts, "<client> · Client issue". */
const V4_TITLE: Record<string, string> = { CLIENT_ISSUE: 'Client issue', MEETING: 'Meeting', DAILY_LOG: 'Daily log' };

/** ADR 0059: Draft and Delivery name themselves in the notice; Update keeps the usual words. */
export const TYPE_WORD: Record<string, string> = { DRAFT: 'Draft', DELIVERY: 'Delivery' };

/** ADR 0059: "<team> posted a Draft · <project>", or null for a plain update. */
export const typedLine = (v: { projectName: string; actorName: string; teamName?: string | null; updateType?: string | null }): string | null => {
  const word = TYPE_WORD[v.updateType ?? ''];
  return word ? `${v.teamName || v.actorName} posted a ${word} · ${v.projectName}` : null;
};

const STATUS_WORD: Record<string, string> = { ACKNOWLEDGED: 'Acknowledged', DONE: 'Done', RESOLVED: 'resolved', WIP: 'in progress' };

/** The one-line text shown in the toast, the bell and the browser notification. */
export const noticeText = (
  type: NotificationType,
  v: {
    projectName: string;
    actorName: string;
    kind?: string;
    phrase?: string;
    status?: string;
    teamName?: string | null;
    updateType?: string | null;
    orderNumber?: string | null;
    client?: string | null;
    preview?: string | null;
    scheduledAt?: string | null;
    minutes?: number | null;
    progress?: number | null;
  },
): string => {
  switch (type) {
    case NOTIFICATION_TYPE.WORK_ITEM_NEW:
      return (
        typedLine(v) ??
        v4Line({ ...v, client: v.client || v.projectName }) ??
        `${POST_LINE[v.kind ?? ''] ?? 'New update'} · ${v.projectName} · from ${v.actorName}`
      );
    case NOTIFICATION_TYPE.MAINTENANCE_PROJECT_CREATED:
      return `New maintenance project · ${v.projectName} · from ${v.actorName}`;
    case NOTIFICATION_TYPE.WORK_QUICK_UPDATE:
      return `${v.actorName}: ${v.phrase ?? ''} · ${v.projectName}`;
    case NOTIFICATION_TYPE.WORK_STATUS_CHANGED:
      return `${v.actorName} marked your update ${STATUS_WORD[v.status ?? ''] ?? v.status} · ${v.projectName}`;
    case NOTIFICATION_TYPE.WORK_WAITING:
      return `${['Waiting', v.phrase].filter(Boolean).join(' ')} · nobody picked it up · ${v.projectName}`;
    case NOTIFICATION_TYPE.ISSUE_RAISED:
      return `Issue raised · ${v.projectName} · from ${v.actorName}`;
    case NOTIFICATION_TYPE.ISSUE_STATUS_CHANGED:
      return `Issue ${STATUS_WORD[v.status ?? ''] ?? (v.status ?? '').replace(/_/g, ' ').toLowerCase()} · ${v.projectName} · by ${v.actorName}`;
    case NOTIFICATION_TYPE.MEETING_SCHEDULED:
      return `Meeting scheduled · ${v.projectName} · by ${v.actorName}`;
    case NOTIFICATION_TYPE.MEETING_CHANGED:
      return `Meeting rescheduled · ${v.projectName} · by ${v.actorName}`;
    case NOTIFICATION_TYPE.MEETING_CANCELLED:
      return `Meeting cancelled · ${v.projectName} · by ${v.actorName}`;
    case NOTIFICATION_TYPE.MEETING_REMINDER:
      return `Meeting in ${v.minutes ?? 30} minutes · ${v.projectName}`;
    case NOTIFICATION_TYPE.ORDER_ADDED:
      return `New order ${v.orderNumber ? `#${v.orderNumber} on` : 'from'} ${v.client ?? v.projectName}`;
    case NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED:
      return `New project assigned · ${v.projectName}${v.actorName ? ` · by ${v.actorName}` : ''}`;
    default:
      return v.projectName;
  }
};

const TITLE_WORD: Partial<Record<NotificationType, string>> = {
  [NOTIFICATION_TYPE.MAINTENANCE_PROJECT_CREATED]: 'New maintenance project',
  [NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED]: 'New project assigned',
  [NOTIFICATION_TYPE.WORK_QUICK_UPDATE]: 'Quick update',
  [NOTIFICATION_TYPE.WORK_STATUS_CHANGED]: 'Update marked',
  [NOTIFICATION_TYPE.WORK_WAITING]: 'Still waiting',
  [NOTIFICATION_TYPE.ISSUE_RAISED]: 'Issue raised',
  [NOTIFICATION_TYPE.ISSUE_STATUS_CHANGED]: 'Issue updated',
  [NOTIFICATION_TYPE.MEETING_SCHEDULED]: 'Meeting scheduled',
  [NOTIFICATION_TYPE.MEETING_CHANGED]: 'Meeting rescheduled',
  [NOTIFICATION_TYPE.MEETING_CANCELLED]: 'Meeting cancelled',
  [NOTIFICATION_TYPE.MEETING_REMINDER]: 'Meeting in 30 minutes',
};

/** ADR 0043: the push title, "New client message · <project>". */
export const noticeTitle = (type: NotificationType, projectName: string, kind?: string, client?: string | null): string => {
  // v4 UI wording, Notifications: the push title of a new order is just "New order".
  if (type === NOTIFICATION_TYPE.ORDER_ADDED) return 'New order';
  if (type === NOTIFICATION_TYPE.WORK_ITEM_NEW && V4_TITLE[kind ?? '']) return `${client || projectName} · ${V4_TITLE[kind ?? '']}`;
  const what = type === NOTIFICATION_TYPE.WORK_ITEM_NEW ? (POST_LINE[kind ?? ''] ?? 'New update') : (TITLE_WORD[type] ?? 'STA PORTAL');
  return `${what} · ${projectName}`;
};

export const PREVIEW_CHARS = 100;

/** ADR 0043: the first 100 characters of a post, white space collapsed; null when there is no text. */
export const previewOf = (body: string | null | undefined): string | null => {
  const t = (body ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > PREVIEW_CHARS ? `${t.slice(0, PREVIEW_CHARS - 1)}…` : t;
};

/** ADR 0043: the page a notice opens. Meetings and issues have their own pages; everything else is the My Work item. */
export const noticeUrl = (projectId: string, itemId?: string, extra?: Record<string, unknown>, type?: NotificationType): string => {
  // A new project for the team opens the Projects page: there is no thread on My tickets yet.
  if (type === NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED) return `/projects/${projectId}`;
  const meetingId = typeof extra?.meetingId === 'string' ? extra.meetingId : null;
  const issueId = typeof extra?.issueId === 'string' ? extra.issueId : null;
  if (meetingId) return `/meetings?meeting=${meetingId}`;
  if (issueId) return `/issues?projectId=${projectId}&issue=${issueId}`;
  return itemUrl(projectId, itemId);
};

/** The people of one side's team by role: team members, the team's Lead (Head), and the Managers above it. */
type SideRoles = { members: string[]; leads: string[]; deputies: string[]; managers: string[] };

/**
 * T-281: the same people as sidePeopleIds (active, not deleted), split by role. Managers are the Heads and Deputies of
 * the units between the team and its department (service line) and the department's Managers.
 */
export const sideRoles = async (db: Tx, tree: OrgTree, teamId: string | null): Promise<SideRoles> => {
  const out: SideRoles = { members: [], leads: [], deputies: [], managers: [] };
  if (!teamId || !tree.has(teamId)) return out;
  const chain = ancestorsOf(tree, teamId).filter((u) => u.id !== teamId);
  const above = chain.filter((u) => u.type !== 'DEPARTMENT').map((u) => u.id);
  const departments = chain.filter((u) => u.type === 'DEPARTMENT').map((u) => u.id);
  const rows = await db.membership.findMany({
    where: {
      OR: [
        { unitId: teamId },
        ...(above.length ? [{ unitId: { in: above }, position: { in: ['HEAD' as const, 'DEPUTY' as const] } }] : []),
        ...(departments.length ? [{ unitId: { in: departments }, position: 'MANAGER' as const }] : []),
      ],
      user: { accountStatus: 'ACTIVE', deletedAt: null },
    },
    select: { userId: true, unitId: true, position: true },
  });
  for (const r of rows) {
    if (r.unitId !== teamId) out.managers.push(r.userId);
    else if (r.position === 'HEAD') out.leads.push(r.userId);
    else if (r.position === 'DEPUTY') out.deputies.push(r.userId);
    else out.members.push(r.userId);
  }
  return out;
};

/**
 * ADR 0106: the Operation Managers a project without a team waits for: the Heads and Deputies of its service line
 * (the project's own line, else the line named as its category) and the Managers of the department above.
 * 2026-12-30: a service that maps to no line, or to more than one, is the Super Admin's alone.
 */
export const noTeamManagers = async (db: Tx, tree: OrgTree, p: NoticeProject & { serviceLineId?: string | null }): Promise<string[]> => {
  if (p.teamId) return [];
  const known = p.category !== undefined && p.serviceLineId !== undefined;
  const row = known ? null : await db.project.findUnique({ where: { id: p.id }, select: { category: true, serviceLineId: true } });
  const category = p.category !== undefined ? p.category : (row?.category ?? null);
  const serviceLineId = p.serviceLineId !== undefined ? p.serviceLineId : (row?.serviceLineId ?? null);
  const lines = serviceLineId ? [serviceLineId] : linesOfCategory(tree, category);
  if (lines.length !== 1) {
    const admins = await db.user.findMany({ where: { systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null }, select: { id: true } });
    return admins.map((u) => u.id);
  }
  const above = [...tree.values()].filter((u) => u.type === 'DEPARTMENT' && u.departmentKind === 'OPERATION').map((u) => u.id);
  const rows = await db.membership.findMany({ where: { unitId: { in: [...lines, ...above] }, position: { not: 'MEMBER' }, user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { userId: true } });
  return [...new Set(rows.map((r) => r.userId))];
};

/** T-281: the active person holding the project's profile now (looked up at send time), or null. */
export const currentHolderId = async (db: Tx, p: NoticeProject): Promise<string | null> => {
  const profileId = p.profileId !== undefined ? p.profileId : ((await db.project.findUnique({ where: { id: p.id }, select: { profileId: true } }))?.profileId ?? null);
  if (!profileId) return null;
  const hold = await db.profileHold.findFirst({
    where: { profileId, endedAt: null, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    orderBy: { startedAt: 'desc' },
    select: { userId: true },
  });
  return hold?.userId ?? null;
};

/**
 * T-294 / ADR 0060 §6.3: the Operation people linked to the project, read at send time. `assignees` are the current
 * order's members (for a new order, `last`: the members of the order assigned most recently on the project), earliest
 * first, and `assignee` the first of them; `helpers` the helpers; `linked` everyone who is a member of any order or a
 * helper. Only active people still in the team count, the same people who can open the project (`projectWhere`).
 * ADR 0155: every member hears what the single assignee heard.
 */
export const opsLinks = async (
  db: Tx,
  p: NoticeProject,
  opts: { last?: boolean; orderId?: string | null } = {},
): Promise<{ assignee: string | null; assignees: string[]; helpers: string[]; linked: string[] }> => {
  const none = { assignee: null, assignees: [], helpers: [], linked: [] };
  if (!p.teamId) return none;
  const [members, helperRows, current, posted] = await Promise.all([
    db.orderAssignee.findMany({ where: { order: { projectId: p.id } }, orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { orderId: true, userId: true, assignedAt: true } }),
    db.projectHelper.findMany({ where: { projectId: p.id }, select: { userId: true } }),
    db.project.findUnique({ where: { id: p.id }, select: { currentOrderId: true } }),
    // A post on a chosen order (e.g. a Client issue on a Delivered order) goes to that order's members, not the current one's.
    opts.orderId
      ? db.order.findFirst({ where: { id: opts.orderId, projectId: p.id }, select: { id: true, deliveredByTeamId: true } })
      : Promise.resolve(null),
  ]);
  const candidates = [...new Set([...members.map((o) => o.userId), ...helperRows.map((h) => h.userId)])];
  if (candidates.length === 0) return none;
  const units = await teamUnitWhere(db, p, p.teamId);
  const unitIds = typeof units === 'string' ? [units] : units.in;
  if (posted?.deliveredByTeamId && !unitIds.includes(posted.deliveredByTeamId)) unitIds.push(posted.deliveredByTeamId);
  const inTeam = new Set(
    (
      await db.membership.findMany({
        // ADR 0142: people of an extra Operation team count as the main team's do; so do the chosen order's Delivered By team.
        where: { unitId: unitIds.length === 1 ? unitIds[0] : { in: unitIds }, userId: { in: candidates }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
        select: { userId: true },
      })
    ).map((m) => m.userId),
  );
  const latest = [...members].sort((a, b) => b.assignedAt.getTime() - a.assignedAt.getTime())[0]?.orderId ?? null;
  const pick = opts.last ? latest : posted ? posted.id : (current?.currentOrderId ?? null);
  const assignees = pick ? [...new Set(members.filter((r) => r.orderId === pick).map((r) => r.userId))].filter((id) => inTeam.has(id)) : [];
  return {
    assignee: assignees[0] ?? null,
    assignees,
    helpers: helperRows.map((h) => h.userId).filter((id) => inTeam.has(id)),
    linked: candidates.filter((id) => inTeam.has(id)),
  };
};

/**
 * T-282 / ADR 0060 §5: who gets the ids-only project events (work_changed, order.created) of a project. Operation side:
 * the team's people (sidePeopleIds). Sales side: the team's Leads and the Managers above it, and the person holding
 * the profile now (looked up at send time). Plain Sales members who do not hold the profile see none of its projects
 * (T-279), so a member who lost the profile gets no more of its project events. T-294: on the Operation side the same
 * holds for members: the team's Leads and Managers, plus the people linked as assignee or helper (`opsLinks`), so the
 * person who lost an order gets no more of the project's events.
 */
export const projectEventPeople = async (db: Tx, tree: OrgTree, p: NoticeProject, sides: Side[] = ['OPERATION', 'SALES']): Promise<string[]> => {
  const ids = new Set<string>();
  for (const s of sides) {
    const teamId = sideTeamId(p, s);
    if (!teamId && s === 'OPERATION') for (const id of await noTeamManagers(db, tree, p)) ids.add(id);
    if (!teamId) continue;
    for (const id of await sidePeopleIds(db, tree, teamId, { leadersOnly: true })) ids.add(id);
    // ADR 0142: the Leaders and Managers of every extra Operation team too.
    if (s === 'OPERATION') for (const t of await extraTeamIdsOf(db, p)) for (const id of await sidePeopleIds(db, tree, t, { leadersOnly: true })) ids.add(id);
    if (s === 'OPERATION') for (const id of (await opsLinks(db, p)).linked) ids.add(id);
    if (s === 'SALES') {
      const holder = await currentHolderId(db, p);
      if (holder) ids.add(holder);
    }
  }
  return [...ids];
};

/** Sets a class unless the person already has a louder one (normal or escalation beats silent). */
const put = (m: Map<string, Delivery>, id: string, d: Delivery) => {
  const had = m.get(id);
  if (!had || had === DELIVERY.SILENT) m.set(id, d);
};

/**
 * Who hears about it and how loud (ADR 0056, amended by ADR 0060 §5.4, T-281). Computed when the notice is sent.
 * - Sales side: the person holding the profile now (normal) and the Sales team's Lead. The Lead is silent (row, count
 *   and live list only) unless the notice is an escalation, nobody holds the profile ("Nobody holding": loud), or the
 *   Lead turned "Play sound for every notification" on. Other Sales members get nothing.
 * - Operation side (T-294 / ADR 0060 §6.3): the current order's assignee and the helpers (normal) and the Ops Lead
 *   (silent, same rules). With no assignee: the Ops Lead and the Lead's backup only, both normal. A new order goes to
 *   the last assignee instead. Plain members who are neither assignee nor helper get nothing, not even the quiet list.
 *   `leadersOnly` (waiting reminders) keeps the Lead (silent) and the Deputies (normal), as before.
 * - Managers (service line Heads and Deputies, department Managers) only for escalations.
 * - Escalations are loud for everyone. Then, as ADR 0056: minus the actor, minus Super Admins, and, when the acting
 *   side is not itself a target, minus everyone on the acting side of this project.
 * `quiet` lists the target sides' other people, who get a live list update instead of a notice.
 */
/**
 * ADR 0077: besides escalations, Operation Managers also hear about new projects and orders, opened tickets (Client issue,
 * Client wants an update, Request info), issues and meetings. Ordinary messages and updates stay with the team.
 */
const MANAGER_TYPES = new Set<string>([
  NOTIFICATION_TYPE.ORDER_ADDED,
  NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
  NOTIFICATION_TYPE.MAINTENANCE_PROJECT_CREATED,
  NOTIFICATION_TYPE.ISSUE_RAISED,
  NOTIFICATION_TYPE.MEETING_SCHEDULED,
  NOTIFICATION_TYPE.MEETING_CHANGED,
  NOTIFICATION_TYPE.MEETING_CANCELLED,
]);
const MANAGER_KINDS = new Set<string>([...TICKET_KINDS, 'MEETING']);
export const managerHears = (type?: string, kind?: string): boolean =>
  !!type && (MANAGER_TYPES.has(type) || (type === NOTIFICATION_TYPE.WORK_ITEM_NEW && !!kind && MANAGER_KINDS.has(kind)));

export const noticeAudience = async (
  db: Tx,
  tree: OrgTree,
  p: NoticeProject,
  to: Side[],
  fromSide: Side | null,
  actorId: string | null,
  opts: { leadersOnly?: boolean; type?: string; kind?: string; orderId?: string | null } = {},
): Promise<{ delivery: Map<string, Delivery>; quiet: string[] }> => {
  const escalation = !!opts.type && isEscalationType(opts.type);
  const m = new Map<string, Delivery>();
  const everyone = new Set<string>();
  const leads: string[] = [];
  const noLineAdmins = new Set<string>();
  for (const s of to) {
    // ADR 0104: a message on a BDT order is for everyone in BDT.
    if (s === 'OPERATION' && p.teamId && p.teamId === bdtTeamOf(tree)) {
      for (const id of await sidePeopleIds(db, tree, p.teamId)) {
        everyone.add(id);
        put(m, id, escalation ? DELIVERY.ESCALATION : DELIVERY.NORMAL);
      }
      continue;
    }
    // ADR 0106: until there is a team, its Managers are the Operation side and hear everything.
    if (s === 'OPERATION' && !p.teamId) {
      const waiting = await noTeamManagers(db, tree, p);
      // 2026-12-30: a new order whose service has no service line goes to the Super Admin's bell (the one exception to ADR 0056).
      if (opts.type === NOTIFICATION_TYPE.ORDER_ADDED) for (const id of waiting) noLineAdmins.add(id);
      for (const id of waiting) {
        everyone.add(id);
        put(m, id, escalation ? DELIVERY.ESCALATION : DELIVERY.NORMAL);
      }
      continue;
    }
    const r = await sideRoles(db, tree, sideTeamId(p, s));
    // T-282: a plain Sales member reaches a project only while holding its profile (T-279), so they are not in the
    // quiet list; the holder is added below. A member who lost the profile gets no more of its project events.
    // T-294: the same for plain Operation members; the assignee and helpers are added below.
    for (const id of [...r.leads, ...r.deputies, ...r.managers]) everyone.add(id);
    if (escalation) for (const id of r.managers) put(m, id, DELIVERY.ESCALATION);
    // ADR 0077: the Operation Managers only; Sales has no Manager (ADR 0075).
    else if (s === 'OPERATION' && managerHears(opts.type, opts.kind)) for (const id of r.managers) put(m, id, DELIVERY.NORMAL);
    if (s === 'SALES') {
      if (!sideTeamId(p, s)) continue;
      const holder = opts.leadersOnly ? null : await currentHolderId(db, p);
      if (holder) {
        everyone.add(holder);
        put(m, holder, escalation ? DELIVERY.ESCALATION : DELIVERY.NORMAL);
      }
      const nobodyHolds = !opts.leadersOnly && !holder;
      for (const id of r.leads) {
        if (escalation) put(m, id, DELIVERY.ESCALATION);
        else if (nobodyHolds) put(m, id, DELIVERY.NORMAL);
        else leads.push(id);
      }
    } else {
      const loud = escalation ? DELIVERY.ESCALATION : DELIVERY.NORMAL;
      const teamId = sideTeamId(p, s);
      if (!teamId) continue;
      // ADR 0142: each extra Operation team's Leaders and Managers hear as the main team's do.
      const extras = await extraTeamIdsOf(db, p);
      const extraRoles = await Promise.all(extras.map((t) => sideRoles(db, tree, t)));
      for (const er of extraRoles) {
        for (const id of [...er.leads, ...er.deputies, ...er.managers]) everyone.add(id);
        if (escalation) for (const id of er.managers) put(m, id, DELIVERY.ESCALATION);
        else if (managerHears(opts.type, opts.kind)) for (const id of er.managers) put(m, id, DELIVERY.NORMAL);
      }
      if (opts.leadersOnly) {
        for (const er of extraRoles) {
          r.deputies.push(...er.deputies);
          r.leads.push(...er.leads);
        }
        for (const id of r.deputies) put(m, id, loud);
        for (const id of r.leads) {
          if (escalation) put(m, id, DELIVERY.ESCALATION);
          else leads.push(id);
        }
        continue;
      }
      // ADR 0096: the old team's people who kept the thread after a team change hear it as they did before.
      const followers = (
        await db.projectFollower.findMany({ where: { projectId: p.id, user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { userId: true } })
      ).map((f) => f.userId);
      for (const id of followers) {
        everyone.add(id);
        put(m, id, loud);
      }
      const links = await opsLinks(db, p, { last: opts.type === NOTIFICATION_TYPE.ORDER_ADDED, orderId: opts.orderId });
      for (const id of links.linked) everyone.add(id);
      const teams = [teamId, ...extras];
      const leadOf = await opsLeadsOf(db, teams);
      if (links.assignee) {
        for (const id of links.assignees) put(m, id, loud);
        for (const id of links.helpers) put(m, id, loud);
      }
      const backupOf = links.assignee ? null : await leadBackupsOf(db, teams);
      for (const t of teams) {
        const lead = leadOf.get(t)?.id ?? null;
        if (lead) everyone.add(lead);
        if (links.assignee) {
          if (lead) {
            if (escalation) put(m, lead, DELIVERY.ESCALATION);
            else leads.push(lead);
          }
        } else {
          const backup = backupOf?.get(t)?.id ?? null;
          for (const id of [lead, backup]) if (id) {
            everyone.add(id);
            put(m, id, loud);
          }
        }
      }
    }
  }
  if (leads.length) {
    const soundOn = await leadSoundOnAmong(db, leads);
    for (const id of leads) put(m, id, soundOn.has(id) ? DELIVERY.NORMAL : DELIVERY.SILENT);
  }
  if (actorId) {
    m.delete(actorId);
    everyone.delete(actorId);
  }
  if (fromSide && !to.includes(fromSide) && m.size) {
    for (const id of await sidePeopleIds(db, tree, sideTeamId(p, fromSide))) m.delete(id);
    if (fromSide === 'OPERATION') for (const t of await extraTeamIdsOf(db, p)) for (const id of await sidePeopleIds(db, tree, t)) m.delete(id);
  }
  const kept = new Set(await withoutSuperAdmins(db, [...m.keys()]));
  for (const id of [...m.keys()]) if (!kept.has(id) && !noLineAdmins.has(id)) m.delete(id);
  return { delivery: m, quiet: [...everyone].filter((id) => !m.has(id)) };
};

/** The recipients of noticeAudience, without their classes. */
export const noticeRecipients = async (
  db: Tx,
  tree: OrgTree,
  p: NoticeProject,
  to: Side[],
  fromSide: Side | null,
  actorId: string | null,
  opts: { leadersOnly?: boolean; type?: string; kind?: string } = {},
): Promise<string[]> => [...(await noticeAudience(db, tree, p, to, fromSide, actorId, opts)).delivery.keys()];

/** ADR 0056: Super Admin gets no work notifications, even with a team membership. */
export const withoutSuperAdmins = async (db: Tx, ids: string[]): Promise<string[]> => {
  if (ids.length === 0) return ids;
  const admins = await db.user.findMany({ where: { id: { in: ids }, systemRole: 'SUPER_ADMIN' }, select: { id: true } });
  if (admins.length === 0) return ids;
  const drop = new Set(admins.map((a) => a.id));
  return ids.filter((id) => !drop.has(id));
};

export type WorkNoticeInput = {
  type: NotificationType;
  to: Side[];
  fromSide: Side | null;
  actorId: string | null;
  itemId?: string;
  popup: boolean;
  leadersOnly?: boolean;
  kind?: string;
  /** ADR 0059: the work update's type. */
  updateType?: string;
  phrase?: string;
  status?: string;
  /** ADR 0043: the post's text; only its first 100 characters are kept. */
  preview?: string | null;
  extra?: Record<string, unknown>;
  /** The post's order: its members are the Operation people who hear it (else the project's current order). */
  orderId?: string | null;
  /** ADR 0159: people who get an ORDER_MENTION for this message instead; their lists still update. */
  exclude?: string[];
};

export const itemUrl = (projectId: string, itemId?: string) =>
  `/my-work?project=${projectId}${itemId ? `&item=${itemId}` : ''}`;

/** ADR 0043: of these people, who muted this project. */
export const mutedAmong = async (db: Tx, projectId: string, userIds: string[]): Promise<Set<string>> => {
  if (userIds.length === 0) return new Set();
  const rows = await db.projectMute.findMany({ where: { projectId, userId: { in: userIds } }, select: { userId: true } });
  return new Set(rows.map((r) => r.userId));
};

/** Saves the rows in the caller's transaction; `publish()` after the commit sends them live and, for popups, to Web Push. */
export const workNotice = async (tx: Tx, tree: OrgTree, p: NoticeProject, n: WorkNoticeInput, at: Date = new Date()) => {
  const { delivery, quiet } = await noticeAudience(tx, tree, p, n.to, n.fromSide, n.actorId, { leadersOnly: n.leadersOnly, type: n.type, kind: n.kind, orderId: n.orderId });
  for (const id of n.exclude ?? []) if (delivery.delete(id)) quiet.push(id);
  const ids = [...delivery.keys()];
  // T-281: the target sides' people who get no notice still see their lists and counts change.
  const announceQuiet = () => (quiet.length ? queueFanout({ userIds: quiet, event: { type: 'work_changed', projectId: p.id, byId: n.actorId } }) : Promise.resolve());
  if (ids.length === 0) return { recipients: ids, publish: announceQuiet };
  const actorName = n.actorId ? ((await tx.user.findUnique({ where: { id: n.actorId }, select: { fullName: true } }))?.fullName ?? 'Someone') : '';
  const teamName = sideTeamName(p, n.fromSide);
  const orderNumber = typeof n.extra?.orderNumber === 'string' ? n.extra.orderNumber : null;
  const scheduledAt = typeof n.extra?.scheduledAt === 'string' ? n.extra.scheduledAt : null;
  const minutes = typeof n.extra?.minutes === 'number' ? n.extra.minutes : null;
  const progress = typeof n.extra?.progress === 'number' ? n.extra.progress : null;
  const text = noticeText(n.type, { projectName: p.name, actorName, kind: n.kind, phrase: n.phrase, status: n.status, teamName, updateType: n.updateType, orderNumber, client: p.clientUserId, preview: n.preview, scheduledAt, minutes, progress });
  const typed = n.type === NOTIFICATION_TYPE.WORK_ITEM_NEW && !!TYPE_WORD[n.updateType ?? ''];
  const preview = previewOf(n.preview);
  const payload = {
    projectId: p.id,
    itemId: n.itemId ?? null,
    projectName: p.name,
    actorName,
    teamName,
    time: at.toISOString(),
    popup: n.popup,
    text,
    preview,
    kind: n.kind ?? null,
    updateType: n.updateType ?? null,
    orderNumber: p.orderNumber,
    name: p.name,
    clientName: p.clientUserId,
    fromSide: n.fromSide,
    byId: n.actorId,
    ...(n.extra ?? {}),
  };
  // ADR 0043: people who muted the project keep the row and the event, but get no push.
  const muted = n.popup ? await mutedAmong(tx, p.id, ids) : new Set<string>();
  const push = n.popup
    ? {
        // T-281: silent people (a Lead's default) get the row and the live count, never a push.
        userIds: ids.filter((id) => !muted.has(id) && delivery.get(id) !== DELIVERY.SILENT),
        notice: {
          title: typed || n.type === NOTIFICATION_TYPE.MEETING_REMINDER ? text : noticeTitle(n.type, p.name, n.kind, p.clientUserId),
          body: preview && actorName ? `${actorName}: ${preview}` : text,
          tag: `work-${p.id}`,
          url: noticeUrl(p.id, n.itemId, n.extra, n.type),
          projectName: p.name,
          type: n.type,
        },
      }
    : undefined;
  // ADR 0051: publish() queues one fan-out job (one broadcast, then the pushes in the worker).
  const sent = await notify(tx, ids, n.type, payload as Prisma.InputJsonValue, { delivery, ...(push ? { push } : {}) });
  return {
    recipients: ids,
    publish: async () => {
      await sent.publish();
      await announceQuiet();
    },
  };
};

/** ADR 0046: more than this many new projects for one Operation team in one sync run send one summary instead. */
export const BULK_NOTICE_OVER = 5;

/**
 * ADR 0046: "<n> new projects assigned · <team>" to the same people as a new-project notice (the team's members
 * and its Lead, active only; T-281: Managers no longer). Opens My Work; web push like any popup notice.
 */
export const teamSummaryNotice = async (tx: Tx, tree: OrgTree, team: { id: string; name: string }, count: number, at: Date = new Date()) => {
  // ADR 0060 §6.3 (T-298): the summary is the Lead's work (they assign), so it goes to the team's Lead and, while the
  // Lead is away, the backup standing in today; never to members or Deputies. Each is silent unless sound is on (T-281);
  // Managers get no ordinary notice.
  const r = await sideRoles(tx, tree, team.id);
  const backup = (await awayBackupsOf(tx, [team.id], at)).get(team.id)?.id;
  const people = [...new Set([...r.leads, ...(backup ? [backup] : [])])];
  const delivery = new Map<string, Delivery>();
  const soundOn = await leadSoundOnAmong(tx, people);
  for (const id of people) put(delivery, id, soundOn.has(id) ? DELIVERY.NORMAL : DELIVERY.SILENT);
  // ADR 0077: Managers hear about new projects too.
  for (const id of r.managers) put(delivery, id, DELIVERY.NORMAL);
  const ids = await withoutSuperAdmins(tx, [...delivery.keys()]);
  if (ids.length === 0) return { recipients: ids, publish: async () => undefined };
  const loud = ids.filter((id) => delivery.get(id) !== DELIVERY.SILENT);
  const type = NOTIFICATION_TYPE.PROJECT_BULK_ASSIGNED;
  const text = `${count} new projects assigned · ${team.name}`;
  const payload = { projectId: null, teamId: team.id, teamName: team.name, count, time: at.toISOString(), popup: true, text, actorName: '', fromSide: null, byId: null };
  const sent = await notify(tx, ids, type, payload as Prisma.InputJsonValue, {
    delivery,
    push: { userIds: loud, notice: { title: text, body: 'Open Projects to see them', tag: `team-${team.id}`, url: '/projects', type } },
  });
  return { recipients: ids, publish: sent.publish };
};

export const noticeProjectSelect = {
  id: true,
  name: true,
  orderNumber: true,
  clientUserId: true,
  teamId: true,
  profileId: true,
  category: true,
  team: { select: { name: true } },
  profile: { select: { salesTeamId: true, salesTeam: { select: { name: true } } } },
} as const;

/** workNotice for callers that hold only a project id (issues). */
export const projectNotice = async (tx: Tx, tree: OrgTree, projectId: string, n: WorkNoticeInput, at: Date = new Date()) => {
  const p = await tx.project.findUnique({ where: { id: projectId }, select: noticeProjectSelect });
  if (!p) return { recipients: [] as string[], publish: async () => undefined };
  return workNotice(tx, tree, p, n, at);
};

/**
 * ADR 0038, 0056: tells the people of `sides` (default both) and the actor's other tabs that the project changed, so
 * their Open tab and badges reload: Close and reopen go to both sides (the Open count is the same set for both), a
 * plain post to the actor's own side (the other side already gets the notice). No bell row and no notification.
 * Never throws.
 */
export const announceWorkChange = async (tree: OrgTree, p: NoticeProject, actorId: string, sides: Side[] = ['OPERATION', 'SALES']) => {
  try {
    const ids = new Set<string>([actorId, ...(await projectEventPeople(prisma, tree, p, sides))]);
    // byId lets the person's own screens skip it in the "new updates" bar (ADR 0039). ADR 0051: one queued fan-out job.
    await queueFanout({ userIds: [...ids], event: { type: 'work_changed', projectId: p.id, byId: actorId } });
  } catch (err) {
    console.warn('Open-tab broadcast failed', (err as Error).message);
  }
};
