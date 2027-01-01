import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import { features } from '../../config/features';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { freeSinceFor, salesWaitingFor } from '../Shift/shiftCover.service';
import { countsFor, openHolds } from '../Shift/shiftSession.service';
import { dhakaDay } from '../Ticket/ticket.owner';
import { projectListWhere, workScope } from './work.access';
import { orderLabel, ticketBrief } from './work.desk';
import { lateOrderWhere, orderLate } from './work.late';
import { STAGE_LABEL } from './work.stage';

// T-332 / ADR 0069 §5: the Sales Lead's team dashboard (GET /work/sales-lead-desk). A team view only: the Lead's own
// work stays in My Work.
//
//   Scope    the Sales teams the caller leads (Head, Deputy or a Sales Manager above), never a team they are only a
//            member of. `teamId` narrows to one of them; any other id is refused (403). A member, Operation and the
//            Super Admin (who leads no team) get 403.
//   Boxes    each count is the length of its list in the same answer:
//     freeWithOpenWork    active team profiles nobody holds now with threads waiting on Sales (`salesWaitingFor`,
//                         the Needs someone rule of the Live profiles board, ADR 0071 §3), oldest wait first
//     opsRequestsOver12h  T-333 / ADR 0070: open threads whose turn has been on Sales for more than 12 hours
//     clientUpdatesDue    open Client update due tickets
//     lateOrders          current orders that are late by the one Late rule (work.late.ts)
//     proofPending        current orders in Delivery requested: Operation asked for delivery and no delivery proof
//                         is recorded yet
//     deliveredToday      orders moved to Delivered today (Asia/Dhaka), from the stage log
//   Stations one row per station of the team's profiles ("No station" last): profiles, holders on shift, updates due,
//            unanswered Ops requests (all open ones, and how many are over 12 hours), high-risk clients (clients with
//            an Open, WIP or Dispute issue at High or Critical risk).

export const SALES_LEAD_DESK_NOT_ALLOWED = 'Only a Sales Lead can see this.';
export const OPS_REQUEST_LATE_HOURS = 12;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DHAKA = 6 * HOUR;
const NO_STATION = 'none';

const ticketSelect = {
  id: true,
  type: true,
  ownerSide: true,
  openedAt: true,
  dueAt: true,
  projectId: true,
  orderId: true,
  itemId: true,
  project: { select: { name: true, clientUserId: true, profileName: true, profile: { select: { stationId: true } } } },
  order: { select: { orderNumber: true, orderKey: true } },
} as const satisfies Prisma.TicketSelect;

const orderSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  deadlineAt: true,
  internalDeadlineAt: true,
  project: { select: { name: true, clientUserId: true, profileName: true } },
} as const satisfies Prisma.OrderSelect;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

/** The Sales teams the caller leads; empty for a member, Operation and anyone else. */
export const ledSalesTeams = (actor: Actor, tree: OrgTree): string[] => {
  const scope = workScope(actor, tree);
  if (!scope.userId || actor.systemRole === 'VIEWER') return [];
  return [...scope.salesTeams].filter((t) => !scope.salesMemberTeams.has(t));
};

export const salesLeadDesk = async (actor: Actor, tree: OrgTree, now: Date = new Date(), teamId?: string) => {
  const led = ledSalesTeams(actor, tree);
  if (led.length === 0 || (teamId && !led.includes(teamId))) throw new AppError(403, SALES_LEAD_DESK_NOT_ALLOWED);
  const teams = teamId ? [teamId] : led;
  const project: Prisma.ProjectWhereInput = { AND: [projectListWhere(workScope(actor, tree)), { profile: { salesTeamId: { in: teams } } }] };
  const dayStart = new Date(dhakaDay(now).getTime() - DHAKA);
  // ADR 0147: only orders of the Current KAM tab (or made in the portal).
  const current = { currentFor: { some: project }, AND: [currentTabOrderWhere()] } satisfies Prisma.OrderWhereInput;

  const [units, profiles, owned, late, proof, delivered, issues, waitingRows] = await Promise.all([
    prisma.orgUnit.findMany({ where: { id: { in: teams } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    prisma.profile.findMany({
      where: { isActive: true, salesTeamId: { in: teams } },
      select: { id: true, name: true, salesTeamId: true, station: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    }),
    prisma.ticket.findMany({ where: { status: 'OPEN', ownerSide: 'SALES', project }, orderBy: { openedAt: 'asc' }, select: ticketSelect }),
    prisma.order.findMany({ where: { AND: [lateOrderWhere(now), current] }, select: orderSelect }),
    prisma.order.findMany({ where: { opsStage: 'DELIVERY_REQUESTED', ...current }, orderBy: { updatedAt: 'asc' }, select: orderSelect }),
    prisma.workEvent.findMany({
      where: { type: 'STAGE_CHANGED', createdAt: { gte: dayStart, lt: new Date(dayStart.getTime() + DAY) }, meta: { path: ['to'], equals: 'DELIVERED' }, order: { project, AND: [currentTabOrderWhere()] } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, order: { select: orderSelect } },
    }),
    prisma.issueEntry.findMany({
      where: { status: { in: ['OPEN', 'WIP', 'DISPUTE'] }, riskLevel: { in: ['HIGH', 'CRITICAL'] }, project },
      select: { clientName: true, project: { select: { profile: { select: { stationId: true } } } } },
    }),
    // T-333 / ADR 0070: Requests from Operation are the team's open threads whose turn is on Sales.
    prisma.project.findMany({
      where: { AND: [project, { workOpen: true }, { threadTurn: { side: 'SALES' } }] },
      select: {
        id: true,
        name: true,
        clientUserId: true,
        profileName: true,
        profile: { select: { stationId: true } },
        currentOrder: { select: { id: true, orderNumber: true, orderKey: true } },
        threadTurn: { select: { since: true, latestItemId: true, activityAt: true } },
        tickets: { where: { status: 'OPEN', type: 'CLIENT_ISSUE' }, orderBy: { openedAt: 'asc' }, take: 1, select: { id: true } },
      },
    }),
  ]);
  const ids = profiles.map((p) => p.id);
  const [counts, holds, freeSince, waiting] = await Promise.all([countsFor(ids, now), openHolds(prisma, ids), freeSinceFor(ids), salesWaitingFor(ids)]);
  const holderOf = new Map(holds.map((h) => [h.profileId, h.userId]));

  const ticketView = (t: Omit<Pick<(typeof owned)[number], 'id' | 'ownerSide' | 'openedAt' | 'dueAt' | 'projectId' | 'orderId' | 'itemId' | 'project' | 'order'>, 'ownerSide'> & { type: string; ownerSide: string }) => ({
    ...ticketBrief(t, now),
    projectId: t.projectId,
    orderId: t.orderId,
    itemId: t.itemId,
    orderNumber: t.order ? orderLabel(t.order) : null,
    client: t.project.clientUserId,
    projectName: t.project.name,
    profileName: t.project.profileName,
  });
  const orderView = (o: OrderRow) => {
    const due = orderLate(o, now);
    return {
      id: o.id,
      projectId: o.projectId,
      orderNumber: orderLabel(o),
      client: o.project.clientUserId,
      projectName: o.project.name,
      profileName: o.project.profileName,
      stage: o.opsStage,
      stageLabel: STAGE_LABEL[o.opsStage],
      deadlineAt: due.deadlineAt,
      late: due.late,
      lateMinutes: Math.floor(due.lateMs / 60_000),
    };
  };

  const requests = waitingRows
    // As the Requests from Operation list: a thread with an open Client issue is a CLIENT_ISSUE row with that ticket's id.
    .map((p) => ({
      id: p.tickets[0]?.id ?? p.id,
      type: p.tickets.length ? 'CLIENT_ISSUE' : 'THREAD',
      ownerSide: 'SALES' as const,
      openedAt: p.threadTurn?.since ?? p.threadTurn?.activityAt ?? now,
      dueAt: null,
      projectId: p.id,
      orderId: p.currentOrder?.id ?? null,
      itemId: p.threadTurn?.latestItemId ?? null,
      project: { name: p.name, clientUserId: p.clientUserId, profileName: p.profileName, profile: p.profile },
      order: p.currentOrder ? { orderNumber: p.currentOrder.orderNumber, orderKey: p.currentOrder.orderKey } : null,
    }))
    .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  const over12h = requests.filter((t) => now.getTime() - t.openedAt.getTime() > OPS_REQUEST_LATE_HOURS * HOUR);
  // T-337: no Client updates due box or station column figures while FEATURE_CLIENT_UPDATES is off.
  const updates = features.clientUpdates ? owned.filter((t) => t.type === 'CLIENT_UPDATE_DUE') : [];
  const free = profiles
    .filter((p) => !holderOf.has(p.id) && (waiting.get(p.id)?.waiting ?? 0) > 0)
    .map((p) => ({
      profileId: p.id,
      name: p.name,
      teamId: p.salesTeamId,
      stationId: p.station?.id ?? null,
      stationName: p.station?.name ?? null,
      openProjects: counts.get(p.id)?.openProjects ?? 0,
      openTickets: counts.get(p.id)?.openTickets ?? 0,
      waiting: waiting.get(p.id)?.waiting ?? 0,
      oldestWaitAt: waiting.get(p.id)?.oldestWaitAt ?? null,
      freeSince: freeSince.get(p.id) ?? null,
    }))
    // Oldest wait first, as Needs someone on the board.
    .sort((a, b) => (a.oldestWaitAt?.getTime() ?? 0) - (b.oldestWaitAt?.getTime() ?? 0) || a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const deliveredToday = delivered.flatMap((e) => (e.order && !seen.has(e.order.id) && !!seen.add(e.order.id) ? [{ ...orderView(e.order), deliveredAt: e.createdAt }] : []));

  const lists = {
    freeWithOpenWork: free,
    opsRequestsOver12h: over12h.map(ticketView),
    clientUpdatesDue: updates.map(ticketView),
    lateOrders: late.map(orderView).sort((a, b) => b.lateMinutes - a.lateMinutes),
    proofPending: proof.map(orderView),
    deliveredToday,
  };

  type Station = { stationId: string | null; stationName: string | null; profiles: number; holders: Set<string>; updatesDue: number; opsRequests: number; opsRequestsOver12h: number; clients: Set<string> };
  const stations = new Map<string, Station>();
  const at = (id: string | null | undefined, name: string | null = null): Station => {
    const key = id ?? NO_STATION;
    let s = stations.get(key);
    if (!s) stations.set(key, (s = { stationId: id ?? null, stationName: name, profiles: 0, holders: new Set(), updatesDue: 0, opsRequests: 0, opsRequestsOver12h: 0, clients: new Set() }));
    return s;
  };
  for (const p of profiles) {
    const s = at(p.station?.id, p.station?.name ?? null);
    s.profiles += 1;
    const holder = holderOf.get(p.id);
    if (holder) s.holders.add(holder);
  }
  // A ticket or issue on a project with no profile, or a profile outside the list, lands on "No station".
  const known = (id: string | null | undefined) => (id && stations.has(id) ? id : null);
  for (const t of updates) at(known(t.project.profile?.stationId)).updatesDue += 1;
  for (const t of requests) at(known(t.project.profile?.stationId)).opsRequests += 1;
  for (const t of over12h) at(known(t.project.profile?.stationId)).opsRequestsOver12h += 1;
  for (const i of issues) at(known(i.project?.profile?.stationId)).clients.add(i.clientName.trim().toLowerCase());

  return {
    teams: units.map((u) => ({ teamId: u.id, name: u.name })),
    counts: {
      freeWithOpenWork: lists.freeWithOpenWork.length,
      opsRequestsOver12h: lists.opsRequestsOver12h.length,
      clientUpdatesDue: lists.clientUpdatesDue.length,
      lateOrders: lists.lateOrders.length,
      proofPending: lists.proofPending.length,
      deliveredToday: lists.deliveredToday.length,
    },
    ...lists,
    stations: [...stations.values()]
      .sort((a, b) => Number(a.stationId === null) - Number(b.stationId === null) || (a.stationName ?? '').localeCompare(b.stationName ?? ''))
      .map((s) => ({
        stationId: s.stationId,
        stationName: s.stationName,
        profiles: s.profiles,
        holdersOnShift: s.holders.size,
        updatesDue: s.updatesDue,
        opsRequests: s.opsRequests,
        opsRequestsOver12h: s.opsRequestsOver12h,
        highRiskClients: s.clients.size,
      })),
  };
};

const idSchema = z.string().uuid();

/** GET /work/sales-lead-desk?teamId= */
export const salesLeadDeskHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const team = typeof req.query.teamId === 'string' ? idSchema.safeParse(req.query.teamId) : null;
  if (team && !team.success) throw new AppError(403, SALES_LEAD_DESK_NOT_ALLOWED);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sales Lead desk', data: await salesLeadDesk(req.actor, req.orgTree, new Date(), team?.data) });
});
