import type { OpsStage, Prisma, ProjectStatus } from '../../../generated/prisma/client';
import { hasAssigneeWhere, noAssigneeWhere } from '../Work/work.assignees';

// ADR 0102: the eight steps of an order. The step is worked out from the stored data, never stored. This file is the
// one place that decides it: `flowOf` for a row, and `statusWhere` / `tabWhere` for a query, so a count always equals
// its list. No database access here.
//
//   TEAM       no Operation team
//   MEMBER     a team, nobody assigned, stage To do
//   CHECKLIST  someone assigned, stage To do, checklist not confirmed
//   WORK       stage In progress, Waiting on Sales, QC failed or Revision, or To do with a confirmed checklist
//   QC         stage QC
//   SEND       stage Delivery requested
//   DELIVERED  stage Delivered or Done, or KAM status Delivered
//
// CHECKLIST is reached only from stage To do, so an order already past To do never goes back to it.

export type Step = 'RECEIVED' | 'TEAM' | 'MEMBER' | 'CHECKLIST' | 'WORK' | 'QC' | 'SEND' | 'DELIVERED';
export type FlowCounts = { needsTeam: number; needsMember: number; readyToStart: number; inProgress: number; inQc: number; readyToSend: number; delivered: number };
export type StatusKey = keyof FlowCounts | 'cancelled';
export type OrdersTab = 'open' | 'overdue' | 'soon' | 'issues' | 'delivered' | 'all';
export type Person = { id: string; name: string };

export const STEPS: readonly Step[] = ['RECEIVED', 'TEAM', 'MEMBER', 'CHECKLIST', 'WORK', 'QC', 'SEND', 'DELIVERED'];
export const STEP_LABEL: Record<Step, string> = { RECEIVED: 'Received', TEAM: 'Team', MEMBER: 'Member', CHECKLIST: 'Checklist', WORK: 'Work', QC: 'QC', SEND: 'Send', DELIVERED: 'Delivered' };
export const STATUS_KEYS: readonly StatusKey[] = ['needsTeam', 'needsMember', 'readyToStart', 'inProgress', 'inQc', 'readyToSend', 'delivered', 'cancelled'];
export const ORDERS_TABS: readonly OrdersTab[] = ['open', 'overdue', 'soon', 'issues', 'delivered', 'all'];
export const zeroCounts = (): FlowCounts => ({ needsTeam: 0, needsMember: 0, readyToStart: 0, inProgress: 0, inQc: 0, readyToSend: 0, delivered: 0 });

const STATUS_OF: Record<Exclude<Step, 'RECEIVED'>, keyof FlowCounts> = {
  TEAM: 'needsTeam',
  MEMBER: 'needsMember',
  CHECKLIST: 'readyToStart',
  WORK: 'inProgress',
  QC: 'inQc',
  SEND: 'readyToSend',
  DELIVERED: 'delivered',
};

export const NEXT = {
  team: 'Assign a team',
  member: 'Assign a team member',
  checklist: 'Confirm the checklist and start',
  allDone: 'All tasks done, submit the delivery',
  noTasks: 'Submit the delivery',
  addChecklist: 'Add the checklist',
  fix: 'Fix what QC sent back',
  waiting: 'Waiting for Sales',
  qc: 'Check the delivery',
  send: 'Send the delivery to the client',
  sent: 'Waiting for Delivered in the KAM sheet',
  issue: 'Start work on the issue',
  issueWip: 'Fix the issue',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
} as const;

export const DUE_SOON_DAYS = 3;
const DAY = 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A task's date as "18 Dec" (the column is a plain date). */
export const dayText = (d: Date): string => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;

export type StepInput = {
  kamStatus: ProjectStatus;
  opsStage: OpsStage;
  /** The order's Operation team: its Delivered By team, else the project's team. */
  teamId: string | null;
  assigneeId: string | null;
  checklistConfirmedAt: Date | null;
};

const isDelivered = (o: Pick<StepInput, 'kamStatus' | 'opsStage'>) => o.opsStage === 'DELIVERED' || o.opsStage === 'DONE' || o.kamStatus === 'DELIVERED';

export const stepOf = (o: StepInput): Exclude<Step, 'RECEIVED'> => {
  if (isDelivered(o)) return 'DELIVERED';
  if (!o.teamId) return 'TEAM';
  if (o.opsStage === 'QC') return 'QC';
  if (o.opsStage === 'DELIVERY_REQUESTED') return 'SEND';
  // Whatever the stage: after a team change the work waits until the new Leader gives it to someone.
  if (!o.assigneeId) return 'MEMBER';
  if (o.opsStage === 'TODO' && !o.checklistConfirmedAt) return 'CHECKLIST';
  return 'WORK';
};

export const statusOf = (o: StepInput): StatusKey => (o.kamStatus === 'CANCELLED' ? 'cancelled' : STATUS_OF[stepOf(o)]);

export type FlowTask = { task: string; dueDate: Date | null; doneAt: Date | null };
export type FlowInput = StepInput & {
  /** The checklist rows, in order. */
  tasks: FlowTask[];
  /** Sales marked the delivery that passed QC last as sent to the client. Read only at step SEND. */
  sent?: boolean;
  /** An issue is open on the order. */
  openIssue: boolean;
  /** Every open issue on it is already being worked on. */
  issueStarted?: boolean;
  /** The real people of the order: the Operations Manager of its service line, the team Leader (or today's backup), the assignee, and the Sales member holding the profile now (else the Sales Leader). */
  people: { manager: Person | null; leader: Person | null; assignee: Person | null; sales: Person | null; assignees?: Person[] };
};
export type Flow = {
  step: Exclude<Step, 'RECEIVED'>;
  status: StatusKey;
  stepLabel: string;
  progress: { done: number; total: number } | null;
  withPerson: Person | null;
  nextStep: string;
  urgent: boolean;
  /** The order's own step, without the open issue: that person can go on with it while someone else handles the issue. */
  own: { withPerson: Person | null; nextStep: string };
  /** ADR 0155: everyone the order is with now. A step that is with the member is with every member of the order. */
  withIds: string[];
  /** The same for `own`. */
  ownIds: string[];
};

/** The one function from stored data to the step, the status, who has the order and what they do next. Pure. */
export const flowOf = (o: FlowInput): Flow => {
  const step = stepOf(o);
  const status = statusOf(o);
  const total = o.tasks.length;
  const done = o.tasks.filter((t) => t.doneAt).length;
  const progress = total ? { done, total } : null;
  const { manager, leader, assignee, sales } = o.people;
  const memberIds = o.people.assignees?.length ? o.people.assignees.map((a) => a.id) : assignee ? [assignee.id] : [];
  const idsOf = (p: Person | null, isMember: boolean): string[] => (!p ? [] : isMember ? [...new Set([p.id, ...memberIds])] : [p.id]);
  const base = { step, status, progress };
  if (status === 'cancelled')
    return { ...base, stepLabel: 'Cancelled', withPerson: null, nextStep: NEXT.cancelled, urgent: false, own: { withPerson: null, nextStep: NEXT.cancelled }, withIds: [], ownIds: [] };

  let stepLabel: string = STEP_LABEL[step];
  let withPerson: Person | null = null;
  let nextStep: string = NEXT.delivered;
  if (step === 'TEAM') {
    withPerson = manager;
    nextStep = NEXT.team;
  } else if (step === 'MEMBER') {
    withPerson = leader;
    nextStep = NEXT.member;
  } else if (step === 'CHECKLIST') {
    withPerson = assignee;
    nextStep = NEXT.checklist;
  } else if (step === 'WORK') {
    withPerson = assignee;
    if (progress) stepLabel = `${Math.round((done / total) * 100)}% done`;
    const next = o.tasks.find((t) => !t.doneAt);
    if (o.opsStage === 'WAITING_ON_SALES') {
      withPerson = sales;
      nextStep = NEXT.waiting;
      stepLabel = NEXT.waiting;
    } else if (o.opsStage === 'QC_FAILED') nextStep = NEXT.fix;
    else if (next) nextStep = `Next: ${next.task}${next.dueDate ? `, ${dayText(next.dueDate)}` : ''}`;
    else nextStep = total ? NEXT.allDone : o.checklistConfirmedAt ? NEXT.noTasks : NEXT.addChecklist;
  } else if (step === 'QC') {
    withPerson = leader;
    nextStep = NEXT.qc;
  } else if (step === 'SEND' && o.sent) {
    // Nobody has anything left to do: the sheet turns it Delivered.
    nextStep = NEXT.sent;
    stepLabel = 'Sent';
  } else if (step === 'SEND') {
    withPerson = sales;
    nextStep = NEXT.send;
  }
  const own = { withPerson, nextStep };
  const ownIds = idsOf(withPerson, !!assignee && withPerson === assignee);
  // An open issue comes first, whatever the step: the person doing the work starts on it, and their Leader resolves it (ADR 0102 §16).
  if (o.openIssue) {
    const onIssue = assignee ?? leader ?? manager;
    return { ...base, stepLabel, withPerson: onIssue, nextStep: o.issueStarted ? NEXT.issueWip : NEXT.issue, urgent: true, own, withIds: idsOf(onIssue, !!assignee), ownIds };
  }
  return { ...base, stepLabel, withPerson, nextStep, urgent: false, own, withIds: ownIds, ownIds };
};

// ───────────────────────── The same rules, for a query ─────────────────────────

type W = Prisma.OrderWhereInput;
const NOT_CANCELLED: W = { kamStatus: { not: 'CANCELLED' } };
/** No team at all, or Delivered By names a team the portal does not have (work.orderTeam.ts). */
export const NO_TEAM_WHERE: W = { deliveredByTeamId: null, OR: [{ deliveredBy: { not: null } }, { project: { teamId: null } }] };
const HAS_TEAM: W = { OR: [{ deliveredByTeamId: { not: null } }, { deliveredBy: null, project: { teamId: { not: null } } }] };
/** Not delivered and not cancelled. */
export const OPEN_WHERE: W = { opsStage: { notIn: ['DELIVERED', 'DONE'] }, kamStatus: { notIn: ['DELIVERED', 'CANCELLED'] } };
const DELIVERED_WHERE: W = { AND: [NOT_CANCELLED, { OR: [{ opsStage: { in: ['DELIVERED', 'DONE'] } }, { kamStatus: 'DELIVERED' }] }] };
const withTeam = (...and: W[]): W => ({ AND: [OPEN_WHERE, HAS_TEAM, ...and] });

const WORKING = ['IN_PROGRESS', 'WAITING_ON_SALES', 'QC_FAILED', 'REVISION'] as const;

/** The orders `statusOf` puts in this status. */
export const statusWhere = (status: StatusKey): W => {
  switch (status) {
    case 'cancelled':
      return { kamStatus: 'CANCELLED' };
    case 'delivered':
      return DELIVERED_WHERE;
    case 'needsTeam':
      return { AND: [OPEN_WHERE, NO_TEAM_WHERE] };
    case 'needsMember':
      return withTeam({ opsStage: { in: ['TODO', ...WORKING] } }, noAssigneeWhere);
    case 'readyToStart':
      return withTeam({ opsStage: 'TODO', checklistConfirmedAt: null }, hasAssigneeWhere);
    case 'inProgress':
      return withTeam(hasAssigneeWhere, {
        OR: [{ opsStage: { in: [...WORKING] } }, { opsStage: 'TODO', checklistConfirmedAt: { not: null } }],
      });
    case 'inQc':
      return withTeam({ opsStage: 'QC' });
    case 'readyToSend':
      return withTeam({ opsStage: 'DELIVERY_REQUESTED' });
  }
};

export const ISSUE_OPEN = ['OPEN', 'WIP', 'DISPUTE'] as const;
/** An issue is open on the order: an open issue of the project, shown on the project's current order. */
export const OPEN_ISSUE_WHERE: W = { kamStatus: { not: 'CANCELLED' }, currentFor: { some: {} }, project: { issues: { some: { status: { in: [...ISSUE_OPEN] } } } } };

/** The due date every list shows: the order's KAM deadline. */
export const isOpen = (o: Pick<StepInput, 'kamStatus' | 'opsStage'>) => o.kamStatus !== 'CANCELLED' && !isDelivered(o);
export const isOverdue = (o: Pick<StepInput, 'kamStatus' | 'opsStage'> & { deadlineAt: Date | null }, now: Date) => isOpen(o) && !!o.deadlineAt && o.deadlineAt.getTime() < now.getTime();
/** Due in 3 days; an overdue order is never in it. */
export const isDueSoon = (o: Pick<StepInput, 'kamStatus' | 'opsStage'> & { deadlineAt: Date | null }, now: Date) =>
  isOpen(o) && !!o.deadlineAt && o.deadlineAt.getTime() >= now.getTime() && o.deadlineAt.getTime() <= now.getTime() + DUE_SOON_DAYS * DAY;

/** The orders of a tab of the Orders page. Cancelled orders are in none. */
export const tabWhere = (tab: OrdersTab, now: Date): W => {
  switch (tab) {
    case 'open':
      return OPEN_WHERE;
    case 'overdue':
      return { AND: [OPEN_WHERE, { deadlineAt: { lt: now } }] };
    case 'soon':
      return { AND: [OPEN_WHERE, { deadlineAt: { gte: now, lte: new Date(now.getTime() + DUE_SOON_DAYS * DAY) } }] };
    case 'issues':
      return OPEN_ISSUE_WHERE;
    case 'delivered':
      return DELIVERED_WHERE;
    case 'all':
      return NOT_CANCELLED;
  }
};
