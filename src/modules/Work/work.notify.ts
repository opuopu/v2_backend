import type { Prisma } from '../../../generated/prisma/client';
import type { OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { queueFanout } from '../Notification/notification.fanout';
import { notify } from '../Notification/notification.service';
import { sidePeopleIds, type Side } from './work.access';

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
  team?: { name: string } | null;
  profile?: { salesTeamId: string | null; salesTeam?: { name: string } | null } | null;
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

const STATUS_WORD: Record<string, string> = { ACKNOWLEDGED: 'Acknowledged', DONE: 'Done', RESOLVED: 'resolved', WIP: 'in progress' };

/** The one-line text shown in the toast, the bell and the browser notification. */
export const noticeText = (
  type: NotificationType,
  v: { projectName: string; actorName: string; kind?: string; phrase?: string; status?: string },
): string => {
  switch (type) {
    case NOTIFICATION_TYPE.WORK_ITEM_NEW:
      return `${POST_LINE[v.kind ?? ''] ?? 'New update'} · ${v.projectName} · from ${v.actorName}`;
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
      return `Meeting in 30 minutes · ${v.projectName}`;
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
export const noticeTitle = (type: NotificationType, projectName: string, kind?: string): string => {
  const what = type === NOTIFICATION_TYPE.WORK_ITEM_NEW ? (POST_LINE[kind ?? ''] ?? 'New update') : (TITLE_WORD[type] ?? 'Portal');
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
export const noticeUrl = (projectId: string, itemId?: string, extra?: Record<string, unknown>): string => {
  const meetingId = typeof extra?.meetingId === 'string' ? extra.meetingId : null;
  const issueId = typeof extra?.issueId === 'string' ? extra.issueId : null;
  if (meetingId) return `/meetings?meeting=${meetingId}`;
  if (issueId) return `/issues?projectId=${projectId}&issue=${issueId}`;
  return itemUrl(projectId, itemId);
};

/**
 * Who hears about it (ADR 0056, replaces ADR 0051 point 7): the people of each side in `to`, minus the actor, minus
 * Super Admins (no work notifications), and, when the acting side is not itself a target, minus everyone on the
 * acting side of this project: its team's members, the Leads and Deputies above it and its department Managers. A
 * leader above both teams, or anyone sitting on both teams, is on the acting side and hears nothing. No team on the
 * target side means nobody there. Events addressed to both sides (issues, meetings) still reach both, minus the actor.
 * sidePeopleIds already keeps only active, not deleted users.
 */
export const noticeRecipients = async (
  db: Tx,
  tree: OrgTree,
  p: NoticeProject,
  to: Side[],
  fromSide: Side | null,
  actorId: string | null,
  opts: { leadersOnly?: boolean } = {},
): Promise<string[]> => {
  const ids = new Set<string>();
  for (const s of to) for (const id of await sidePeopleIds(db, tree, sideTeamId(p, s), opts)) ids.add(id);
  if (actorId) ids.delete(actorId);
  if (fromSide && !to.includes(fromSide) && ids.size) {
    for (const id of await sidePeopleIds(db, tree, sideTeamId(p, fromSide))) ids.delete(id);
  }
  return withoutSuperAdmins(db, [...ids]);
};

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
  phrase?: string;
  status?: string;
  /** ADR 0043: the post's text; only its first 100 characters are kept. */
  preview?: string | null;
  extra?: Record<string, unknown>;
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
  const ids = await noticeRecipients(tx, tree, p, n.to, n.fromSide, n.actorId, { leadersOnly: n.leadersOnly });
  if (ids.length === 0) return { recipients: ids, publish: async () => undefined };
  const actorName = n.actorId ? ((await tx.user.findUnique({ where: { id: n.actorId }, select: { fullName: true } }))?.fullName ?? 'Someone') : '';
  const text = noticeText(n.type, { projectName: p.name, actorName, kind: n.kind, phrase: n.phrase, status: n.status });
  const preview = previewOf(n.preview);
  const payload = {
    projectId: p.id,
    itemId: n.itemId ?? null,
    projectName: p.name,
    actorName,
    teamName: sideTeamName(p, n.fromSide),
    time: at.toISOString(),
    popup: n.popup,
    text,
    preview,
    kind: n.kind ?? null,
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
        userIds: ids.filter((id) => !muted.has(id)),
        notice: {
          title: noticeTitle(n.type, p.name, n.kind),
          body: preview && actorName ? `${actorName}: ${preview}` : text,
          tag: `work-${p.id}`,
          url: noticeUrl(p.id, n.itemId, n.extra),
          projectName: p.name,
          type: n.type,
        },
      }
    : undefined;
  // ADR 0051: publish() queues one fan-out job (one broadcast, then the pushes in the worker).
  const sent = await notify(tx, ids, n.type, payload as Prisma.InputJsonValue, push ? { push } : {});
  return { recipients: ids, publish: sent.publish };
};

/** ADR 0046: more than this many new projects for one Operation team in one sync run send one summary instead. */
export const BULK_NOTICE_OVER = 5;

/**
 * ADR 0046: "<n> new projects assigned · <team>" to the same people as a new-project notice (the team, its
 * leaders above and the Manager, active only). Opens My Work; web push like any popup notice.
 */
export const teamSummaryNotice = async (tx: Tx, tree: OrgTree, team: { id: string; name: string }, count: number, at: Date = new Date()) => {
  const ids = await withoutSuperAdmins(tx, await sidePeopleIds(tx, tree, team.id));
  if (ids.length === 0) return { recipients: ids, publish: async () => undefined };
  const type = NOTIFICATION_TYPE.PROJECT_BULK_ASSIGNED;
  const text = `${count} new projects assigned · ${team.name}`;
  const payload = { projectId: null, teamId: team.id, teamName: team.name, count, time: at.toISOString(), popup: true, text, actorName: '', fromSide: null, byId: null };
  const sent = await notify(tx, ids, type, payload as Prisma.InputJsonValue, {
    push: { userIds: ids, notice: { title: text, body: 'Open My Work to see them', tag: `team-${team.id}`, url: '/my-work', type } },
  });
  return { recipients: ids, publish: sent.publish };
};

export const noticeProjectSelect = {
  id: true,
  name: true,
  orderNumber: true,
  clientUserId: true,
  teamId: true,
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
    const ids = new Set<string>([actorId]);
    for (const s of sides) for (const id of await sidePeopleIds(prisma, tree, sideTeamId(p, s))) ids.add(id);
    // byId lets the person's own screens skip it in the "new updates" bar (ADR 0039). ADR 0051: one queued fan-out job.
    await queueFanout({ userIds: [...ids], event: { type: 'work_changed', projectId: p.id, byId: actorId } });
  } catch (err) {
    console.warn('Open-tab broadcast failed', (err as Error).message);
  }
};
