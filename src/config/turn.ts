// ADR 0070 §7: every "whose turn" timer in one place. Change a number here and restart; nothing else reads its own.
//
//   waiting      a thread waiting on a side: a reminder to the person it waits on, then an escalation to their Lead.
//   clientIssue  an open Client issue: a reminder to its owner, then an escalation to the Ops Lead.
//   reopen       Sales may reopen a resolved Client issue for this long after it was resolved.
//
// Each step fires once per waiting period (a new period starts when the turn moves to the other side).

export const TURN_TIMERS = {
  waiting: { reminderHours: 2, escalationHours: 12 },
  clientIssue: { reminderHours: 1, escalationHours: 4 },
  reopen: { windowHours: 48 },
} as const;
