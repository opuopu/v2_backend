/** Every notification type in one place. Later tasks add their types here. */
export const NOTIFICATION_TYPE = {
  JOB_FAILED: 'JOB_FAILED',
  SYNC_ERROR: 'SYNC_ERROR',
  PROJECT_ASSIGNED: 'PROJECT_ASSIGNED',
  PROJECT_TEAM_CHANGED: 'PROJECT_TEAM_CHANGED',
  ISSUE_RAISED: 'ISSUE_RAISED',
  ISSUE_STATUS_CHANGED: 'ISSUE_STATUS_CHANGED',
  ISSUE_LINKED: 'ISSUE_LINKED',
  DEADLINE_24H: 'DEADLINE_24H',
  DEADLINE_2H: 'DEADLINE_2H',
  UPDATE_SHEET_CREATED: 'UPDATE_SHEET_CREATED',
  // ADR 0026: an update now waits on the recipient's side (a request, an answer or a needs-change).
  UPDATE_WAITING: 'UPDATE_WAITING',
  // ADR 0031: a client meeting on an update thread, and its reminder 30 minutes before.
  MEETING_SCHEDULED: 'MEETING_SCHEDULED',
  MEETING_CHANGED: 'MEETING_CHANGED',
  MEETING_CANCELLED: 'MEETING_CANCELLED',
  MEETING_REMINDER: 'MEETING_REMINDER',
  // ADR 0033: a new item waits on the receiving team on My Work.
  WORK_ITEM_NEW: 'WORK_ITEM_NEW',
  // ADR 0037: in-app only (no browser pop-up), and the one alert for an item left New too long.
  WORK_QUICK_UPDATE: 'WORK_QUICK_UPDATE',
  WORK_STATUS_CHANGED: 'WORK_STATUS_CHANGED',
  WORK_WAITING: 'WORK_WAITING',
  // ADR 0040: Sales made a maintenance project by hand.
  MAINTENANCE_PROJECT_CREATED: 'MAINTENANCE_PROJECT_CREATED',
  // ADR 0046: one sync run placed more than 5 new projects with one Operation team; one summary instead.
  PROJECT_BULK_ASSIGNED: 'PROJECT_BULK_ASSIGNED',
  COMPLAINT_CREATED: 'COMPLAINT_CREATED',
  COMPLAINT_STATUS_CHANGED: 'COMPLAINT_STATUS_CHANGED',
  CHAT_MENTION: 'CHAT_MENTION',
} as const;

export type NotificationType = (typeof NOTIFICATION_TYPE)[keyof typeof NOTIFICATION_TYPE];

/** ADR 0043: the Activity filters. "updates" is everything about a project's work, meetings and issues their own. */
export const ACTIVITY_FILTERS = ['all', 'unread', 'updates', 'meetings', 'issues'] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];

export const FILTER_TYPES: Record<'updates' | 'meetings' | 'issues', NotificationType[]> = {
  updates: [
    NOTIFICATION_TYPE.WORK_ITEM_NEW,
    NOTIFICATION_TYPE.WORK_QUICK_UPDATE,
    NOTIFICATION_TYPE.WORK_STATUS_CHANGED,
    NOTIFICATION_TYPE.WORK_WAITING,
    NOTIFICATION_TYPE.MAINTENANCE_PROJECT_CREATED,
    NOTIFICATION_TYPE.PROJECT_ASSIGNED,
    NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
    NOTIFICATION_TYPE.PROJECT_BULK_ASSIGNED,
    NOTIFICATION_TYPE.UPDATE_SHEET_CREATED,
    NOTIFICATION_TYPE.UPDATE_WAITING,
  ],
  meetings: [NOTIFICATION_TYPE.MEETING_SCHEDULED, NOTIFICATION_TYPE.MEETING_CHANGED, NOTIFICATION_TYPE.MEETING_CANCELLED, NOTIFICATION_TYPE.MEETING_REMINDER],
  issues: [NOTIFICATION_TYPE.ISSUE_RAISED, NOTIFICATION_TYPE.ISSUE_STATUS_CHANGED, NOTIFICATION_TYPE.ISSUE_LINKED],
};

/**
 * ADR 0047 (amendment, T-218): technical notices about the system, not about a project, meeting, issue or a person's
 * action. They go only to active Super Admins, never show in Activity, the bell, the unread count or a live toast,
 * and are read on More › System log.
 */
export const SYSTEM_TYPES: NotificationType[] = [NOTIFICATION_TYPE.JOB_FAILED, NOTIFICATION_TYPE.SYNC_ERROR];
export const isSystemType = (type: string): boolean => (SYSTEM_TYPES as string[]).includes(type);
