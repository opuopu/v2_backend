import type { Request } from 'express';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ACTIVE as RUNNING_ISSUE, visible as visibleIssues } from '../Issue/issue.list';
import { dhakaDay } from '../Ticket/ticket.owner';
import { myTasks, orderLabel, ticketBrief } from './work.desk';
import { isDueSoon, isLateOrder } from './work.late';
import { ticketScope, type ScopeTicketRow } from './work.tickets';

// T-323: My dashboard of an Operation member (GET /work/my-desk). Read-only.
//
//  Who: anyone in an Operation team, the same check as GET /work/my-tasks (403 for everyone else). The request
//  carries no user or team filter: everything is worked out from the caller alone, so a member can never read
//  another person's orders or tickets here, and a member of another team gets only their own (usually empty) lists.
//
//  orders   the My tasks list itself (`myTasks`): orders assigned to the caller that are not Done, and the current
//           order of projects where the caller is a helper, inside the project access rule. Each row also carries the
//           project's profile name and `meetingAt`, the project's next meeting that is not cancelled (or null).
//  tickets  T-325: the Waiting on us bucket of the one ticket scope (work.tickets.ts): for a member, open
//           Operation-side tickets on orders assigned to them (the Lead's own tickets left out); for a Lead or Manager,
//           those of their teams. `waitingOnSalesTickets` is the other bucket. `canResolve` is true only on a row
//           that is a real open ticket POST /tickets/:id/resolve takes (a Client issue or a Request delivery), never on
//           a plain thread row (whose id is the project), and never for a Viewer.
//  counts   openOrders = orders length; late and dueSoon = the one rule of work.late.ts (the internal deadline, else
//           the sheet deadline; a late order is never due soon); openTickets = waitingOnUs = tickets length;
//           waitingOnSales = waitingOnSalesTickets length; runningIssues = issues with an open status the caller may
//           see (the Issues list rule) on the projects of those orders.

//  meetingsToday  T-327: today's meetings (Asia/Dhaka day) that are not cancelled, on the projects of those orders:
//           time, project and the join link, soonest first.

const DAY_MS = 24 * 60 * 60 * 1000;
const DHAKA_MS = 6 * 60 * 60 * 1000;
/** The ticket types a thread row can carry that a person resolves; a THREAD row is a project, not a ticket. */
const RESOLVABLE_TYPES = new Set<string>(['CLIENT_ISSUE', 'REQUEST_DELIVERY']);

// ADR 0068 §2: Late and Due soon are the one rule of work.late.ts; kept here by name for older callers.
export { isDueSoon, isLateOrder } from './work.late';

export const myDesk = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  // Throws 403 for anyone outside an Operation team.
  const { tasks } = await myTasks(actor, tree, now);
  const projectIds = [...new Set(tasks.map((t) => t.projectId))];
  const dayStart = new Date(dhakaDay(now).getTime() - DHAKA_MS);
  const [scoped, runningIssues, projectRows, meetingRows, todayRows] = await Promise.all([
    ticketScope(actor, tree, { now }),
    projectIds.length
      ? prisma.issueEntry.count({ where: { AND: [visibleIssues(actor, tree), { status: { in: [...RUNNING_ISSUE] } }, { projectId: { in: projectIds } }] } })
      : Promise.resolve(0),
    projectIds.length ? prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, profileName: true } }) : Promise.resolve([]),
    projectIds.length
      ? prisma.updateMeeting.findMany({
          where: { projectId: { in: projectIds }, cancelledAt: null, scheduledAt: { gte: now } },
          orderBy: { scheduledAt: 'asc' },
          select: { projectId: true, scheduledAt: true },
        })
      : Promise.resolve([]),
    projectIds.length
      ? prisma.updateMeeting.findMany({
          where: { projectId: { in: projectIds }, cancelledAt: null, scheduledAt: { gte: dayStart, lt: new Date(dayStart.getTime() + DAY_MS) } },
          orderBy: { scheduledAt: 'asc' },
          select: { id: true, projectId: true, orderId: true, scheduledAt: true, link: true, project: { select: { name: true, clientUserId: true } } },
        })
      : Promise.resolve([]),
  ]);
  const meetingsToday = todayRows.map((m) => ({
    id: m.id,
    projectId: m.projectId,
    orderId: m.orderId,
    scheduledAt: m.scheduledAt,
    link: m.link,
    client: m.project?.clientUserId ?? null,
    projectName: m.project?.name ?? null,
  }));
  const profileOf = new Map(projectRows.map((p) => [p.id, p.profileName]));
  // The rows come soonest first, so the first one of a project is its next meeting.
  const meetingOf = new Map<string, Date>();
  for (const m of meetingRows) if (m.projectId && !meetingOf.has(m.projectId)) meetingOf.set(m.projectId, m.scheduledAt);
  const orders = tasks.map((t) => ({ ...t, profileName: profileOf.get(t.projectId) ?? null, meetingAt: meetingOf.get(t.projectId) ?? null }));
  const mayResolve = actor.systemRole !== 'VIEWER';
  const view = (t: ScopeTicketRow) => ({
    ...ticketBrief(t, now),
    projectId: t.projectId,
    orderId: t.orderId,
    orderNumber: t.order ? orderLabel(t.order) : null,
    client: t.project.clientUserId,
    projectName: t.project.name,
    bucket: t.bucket,
    canResolve: mayResolve && RESOLVABLE_TYPES.has(t.type),
  });
  const rows = scoped?.rows ?? [];
  const tickets = rows.filter((t) => t.bucket === 'WAITING_ON_US').map(view);
  const waitingOnSalesTickets = rows.filter((t) => t.bucket === 'WAITING_ON_SALES').map(view);
  const due = (t: (typeof tasks)[number]) => ({ internalDeadlineAt: t.internalDeadlineAt, deadlineAt: t.deadlineAt, opsStage: t.stage });
  const late = tasks.filter((t) => isLateOrder(due(t), now)).length;
  return {
    counts: {
      openOrders: tasks.length,
      late,
      dueSoon: tasks.filter((t) => isDueSoon(due(t), now)).length,
      openTickets: tickets.length,
      waitingOnUs: tickets.length,
      waitingOnSales: waitingOnSalesTickets.length,
      runningIssues,
    },
    meetingsToday,
    orders,
    tickets,
    waitingOnSalesTickets,
  };
};

/** GET /work/my-desk */
export const myDeskHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  sendResponse(res, { statusCode: 200, success: true, message: 'My dashboard', data: await myDesk(req.actor, req.orgTree) });
});
