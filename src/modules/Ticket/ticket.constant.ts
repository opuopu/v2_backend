import type { Side } from '../Work/work.access';

// T-290 / ADR 0060 §6: the three person-opened tickets, their side and their first timer.

export type PersonTicketType = 'REQUEST_INFO' | 'CLIENT_ISSUE' | 'CLIENT_WANTS_UPDATE';

/**
 * The work item kind that opens each ticket, and the side that must act on it. ADR 0070 §4: only a Client issue opens
 * a ticket now; Request info and Client wants update follow the thread's turn (work.turn.ts).
 */
export const TICKET_OF_KIND: Record<string, { type: PersonTicketType; ownerSide: Side }> = {
  CLIENT_ISSUE: { type: 'CLIENT_ISSUE', ownerSide: 'OPERATION' },
};

/** Ticket names (v4 UI wording 3.2). */
export const TICKET_NAME: Record<string, string> = {
  REQUEST_INFO: 'Request info',
  CLIENT_ISSUE: 'Client issue',
  REQUEST_DELIVERY: 'Request delivery',
  CLIENT_WANTS_UPDATE: 'Client wants update',
  NEW_ORDER_UNASSIGNED: 'New order not assigned',
  QC_WAITING: 'QC waiting',
  NO_DAILY_LOG: 'No daily log',
  CLIENT_UPDATE_DUE: 'Client update due',
  ESCALATION: 'Escalation',
};

/** The `sla.*` key of the first step (the reminder) and its starting value, used when the key is missing or broken. */
export const FIRST_STEP_HOURS: Record<PersonTicketType, { key: string; fallback: number }> = {
  REQUEST_INFO: { key: 'sla.requestInfo.reminderHours', fallback: 3 },
  CLIENT_ISSUE: { key: 'sla.clientIssue.reminderHours', fallback: 4 },
  CLIENT_WANTS_UPDATE: { key: 'sla.clientWantsUpdate.reminderHours', fallback: 4 },
};

export const TICKET_NOT_FOUND = 'Ticket not found';
export const TICKET_CLOSED_ALREADY = 'This ticket is already closed.';
export const ONLY_OWNER = 'Only the ticket owner can resolve it.';
export const VIEW_ONLY = 'You have view-only access.';
export const REOPEN_ONLY_SALES = 'Only Sales can reopen a Client issue.';
export const REOPEN_ONLY_ISSUE = 'Only a resolved Client issue can be reopened.';
export const REOPEN_TOO_LATE = 'A Client issue can be reopened only within 48 hours of being resolved.';
export const ONLY_MANAGER = 'Only the Operation Manager of this team or the Super Admin can close an escalation.';

/** "25 min", "3 h", "3 h 20 min" (v4 UI wording 3.2, 3.3). */
export const durationText = (minutes: number): string => {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
};
