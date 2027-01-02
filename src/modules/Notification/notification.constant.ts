/** Every notification type in one place. Later tasks add their types here. */
export const NOTIFICATION_TYPE = {
  JOB_FAILED: 'JOB_FAILED',
  SYNC_ERROR: 'SYNC_ERROR',
  PROJECT_ASSIGNED: 'PROJECT_ASSIGNED',
  PROJECT_TEAM_CHANGED: 'PROJECT_TEAM_CHANGED',
  ISSUE_RAISED: 'ISSUE_RAISED',
  ISSUE_STATUS_CHANGED: 'ISSUE_STATUS_CHANGED',
  ISSUE_LINKED: 'ISSUE_LINKED',
  // ADR 0102 §21: every 4 hours in the daytime, how many issues are open and in WIP.
  ISSUES_OPEN: 'ISSUES_OPEN',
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
  // ADR 0159: someone @mentioned the person in an order thread (also when the project is muted).
  ORDER_MENTION: 'ORDER_MENTION',
  // ADR 0060 (T-270): a new order on an existing project, to both sides.
  ORDER_ADDED: 'ORDER_ADDED',
  // ADR 0060 (T-277): profile hold changes made by someone else, to the person affected.
  HOLD_TAKEN_OVER: 'HOLD_TAKEN_OVER',
  HOLD_RELEASED: 'HOLD_RELEASED',
  HOLD_GIVEN: 'HOLD_GIVEN',
  HOLD_TEMP_ACCESS: 'HOLD_TEMP_ACCESS',
  // ADR 0060 (T-278): the minute job's auto release (to the member) and Nobody holding (to the team's Lead).
  SHIFT_AUTO_ENDED: 'SHIFT_AUTO_ENDED',
  NOBODY_HOLDING: 'NOBODY_HOLDING',
  // ADR 0060 (T-280): an Ops user found nothing and asks the profile's Sales Lead to add the project.
  ASK_SALES_TO_ADD: 'ASK_SALES_TO_ADD',
  // ADR 0060 (T-290): a ticket was answered or resolved, to the person who opened it.
  TICKET_CLOSED: 'TICKET_CLOSED',
  // ADR 0060 (T-291): the minute job's reminder (to the owner) and escalation (to the next person, loud).
  TICKET_REMINDER: 'TICKET_REMINDER',
  TICKET_ESCALATED: 'TICKET_ESCALATED',
  // ADR 0060 (T-292), ADR 0155: an order given to each new member, and taken from each member removed.
  ORDER_ASSIGNED: 'ORDER_ASSIGNED',
  ORDER_REASSIGNED_AWAY: 'ORDER_REASSIGNED_AWAY',
  // ADR 0060 (T-293): "Added as helper", to the helper.
  HELPER_ADDED: 'HELPER_ADDED',
  // ADR 0060 (T-296): QC waiting (to the Ops Lead or backup), Sent back (to each member of the order), Request delivery (to the holder).
  QC_WAITING: 'QC_WAITING',
  QC_SENT_BACK: 'QC_SENT_BACK',
  REQUEST_DELIVERY: 'REQUEST_DELIVERY',
  // T-316 (ADR 0063): the one morning reminder for a past project meeting with no recording.
  MEETING_RECORDING_MISSING: 'MEETING_RECORDING_MISSING',
  // ADR 0141 §6: a meeting's AI summary is ready, to everyone on the project (opens the summary popup).
  MEETING_SUMMARY_READY: 'meeting.summary.ready',
  // ADR 0123: BDT sent an update (to its recipient), and it was marked Sent (to the BDT sender).
  BDT_UPDATE_NEW: 'BDT_UPDATE_NEW',
  BDT_UPDATE_SENT: 'BDT_UPDATE_SENT',
  // ADR 0140 §12: Direct Clients (the payload names the client only for people who may see names).
  DC_CLIENT_ROUTED: 'dc.client_routed',
  DC_TEAM_SET: 'dc.team_set',
  DC_ADDED_TO_CHAT: 'dc.added_to_chat',
  DC_UNASSIGNED_CLIENT: 'dc.unassigned_client',
  DC_REPLY_REMINDER: 'dc.reply_reminder',
} as const;

export type NotificationType = (typeof NOTIFICATION_TYPE)[keyof typeof NOTIFICATION_TYPE];

/** ADR 0043: the Activity filters. "updates" is everything about a project's work, meetings and issues their own. */
export const ACTIVITY_FILTERS = ['all', 'unread', 'urgent', 'updates', 'meetings', 'issues'] as const;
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
    NOTIFICATION_TYPE.ORDER_ADDED,
    NOTIFICATION_TYPE.TICKET_CLOSED,
    NOTIFICATION_TYPE.TICKET_REMINDER,
    NOTIFICATION_TYPE.TICKET_ESCALATED,
    NOTIFICATION_TYPE.ORDER_ASSIGNED,
    NOTIFICATION_TYPE.ORDER_REASSIGNED_AWAY,
    NOTIFICATION_TYPE.HELPER_ADDED,
    NOTIFICATION_TYPE.QC_WAITING,
    NOTIFICATION_TYPE.QC_SENT_BACK,
    NOTIFICATION_TYPE.REQUEST_DELIVERY,
  ],
  meetings: [NOTIFICATION_TYPE.MEETING_SCHEDULED, NOTIFICATION_TYPE.MEETING_CHANGED, NOTIFICATION_TYPE.MEETING_CANCELLED, NOTIFICATION_TYPE.MEETING_REMINDER, NOTIFICATION_TYPE.MEETING_RECORDING_MISSING, NOTIFICATION_TYPE.MEETING_SUMMARY_READY],
  issues: [NOTIFICATION_TYPE.ISSUE_RAISED, NOTIFICATION_TYPE.ISSUE_STATUS_CHANGED, NOTIFICATION_TYPE.ISSUE_LINKED, NOTIFICATION_TYPE.ISSUES_OPEN],
};

/**
 * T-327 / ADR 0068: the urgent notices: something is late, waiting on the person, or escalated to them. The Activity
 * badge in the menu counts only the unread ones of these; every other notice is a normal update, listed apart.
 */
export const URGENT_TYPES: NotificationType[] = [
  NOTIFICATION_TYPE.TICKET_REMINDER,
  NOTIFICATION_TYPE.TICKET_ESCALATED,
  NOTIFICATION_TYPE.DEADLINE_24H,
  NOTIFICATION_TYPE.DEADLINE_2H,
  NOTIFICATION_TYPE.WORK_WAITING,
  NOTIFICATION_TYPE.UPDATE_WAITING,
  NOTIFICATION_TYPE.ISSUE_RAISED,
  NOTIFICATION_TYPE.QC_WAITING,
  NOTIFICATION_TYPE.QC_SENT_BACK,
  NOTIFICATION_TYPE.NOBODY_HOLDING,
  NOTIFICATION_TYPE.MEETING_REMINDER,
  NOTIFICATION_TYPE.COMPLAINT_CREATED,
];

/**
 * ADR 0047 (amendment, T-218): technical notices about the system, not about a project, meeting, issue or a person's
 * action. They go only to active Super Admins, never show in Activity, the bell, the unread count or a live toast,
 * and are read on More › System log.
 */
export const SYSTEM_TYPES: NotificationType[] = [NOTIFICATION_TYPE.JOB_FAILED, NOTIFICATION_TYPE.SYNC_ERROR];
export const isSystemType = (type: string): boolean => (SYSTEM_TYPES as string[]).includes(type);
