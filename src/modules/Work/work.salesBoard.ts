import type { Request } from 'express';
import { z } from 'zod';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { dhakaDay } from '../Ticket/ticket.owner';
import { openHolds } from '../Shift/shiftSession.service';
import { orderLabel, ticketBrief } from './work.desk';
import { orderLate } from './work.late';
import { STAGE_LABEL } from './work.stage';
import { salesTicketScope, SALES_SCOPE_NOT_ALLOWED, type SalesTicketRow } from './work.tickets';
import { loadThreads, salesThreadScope } from './work.threads';

// T-348 / ADR 0087: the one Sales dashboard (GET /work/sales-board?teamId=), for a Sales member and a Sales Lead alike.
// Stat cards on top, one table below; the roles differ only in scope and rows.
//
//   Scope    a member: the open projects of the profiles they hold now. A Lead: the open projects of the Sales teams
//            they lead (all of them, not only the free profiles of "Mine"); `teamId` narrows to one of them (403 for
//            any other team, as GET /work/sales-desk).
//   Projects one row per open project of the scope: client, profile, order, stage, whose turn the thread is
//            (`waitingOn`), the due date and Late (work.late.ts), Ready for delivery (an open Request delivery
//            ticket), an open Client issue, and who holds the profile now.
//   Cards    every project card is the number of project rows with that flag, so a card always equals the rows it
//            opens: waitingOnMe (turn on Sales), waitingOnOps (turn on Operation or a Client issue open), readyToDeliver,
//            clientIssues, late. meetingsToday and clientUpdatesDue are their own lists, each the length of its list.
//   Members  a Lead only: one row per member of the teams (and anyone else holding a team profile now) with their
//            shift, the profiles they hold and the counts of the project rows on those profiles; one last row
//            (userId null) for the projects on profiles nobody holds. A member gets an empty list.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DHAKA = 6 * HOUR;
const idSchema = z.string().uuid();

export type BoardProject = {
  projectId: string;
  projectName: string;
  client: string | null;
  profileId: string | null;
  profileName: string | null;
  orderId: string | null;
  orderNumber: string | null;
  stage: string | null;
  stageLabel: string | null;
  waitingOn: 'SALES' | 'OPERATION' | null;
  waitingSince: Date | null;
  itemId: string | null;
  deadlineAt: Date | null;
  late: boolean;
  lateMinutes: number;
  readyToDeliver: boolean;
  clientIssue: boolean;
  holderId: string | null;
  holderName: string | null;
};

type Counted = { projects: number; waitingOnMe: number; readyToDeliver: number; clientIssues: number; late: number };
const countRows = (rows: BoardProject[]): Counted => ({
  projects: rows.length,
  waitingOnMe: rows.filter((r) => r.waitingOn === 'SALES').length,
  readyToDeliver: rows.filter((r) => r.readyToDeliver).length,
  clientIssues: rows.filter((r) => r.clientIssue).length,
  late: rows.filter((r) => r.late).length,
});

export const salesBoard = async (actor: Actor, tree: OrgTree, now: Date = new Date(), teamId?: string) => {
  const s = await salesTicketScope(actor, tree, { teamId });
  if (!s) throw new AppError(403, SALES_SCOPE_NOT_ALLOWED);
  const lead = s.role === 'LEAD';
  const ts = await salesThreadScope(actor, tree, teamId ? { teamId } : lead ? { team: true } : {});
  if (!ts) throw new AppError(403, SALES_SCOPE_NOT_ALLOWED);
  const teams = teamId ? [teamId] : ts.teams;
  const start = new Date(dhakaDay(now).getTime() - DHAKA);

  const [threads, meetings, units] = await Promise.all([
    loadThreads(ts),
    prisma.updateMeeting.findMany({
      where: { cancelledAt: null, scheduledAt: { gte: start, lt: new Date(start.getTime() + DAY) }, project: s.project },
      orderBy: { scheduledAt: 'asc' },
      select: { id: true, projectId: true, orderId: true, scheduledAt: true, note: true, link: true, project: { select: { name: true, clientUserId: true, profileName: true } } },
    }),
    // Every team the Lead leads, also when narrowed, so the page can offer the others.
    lead ? prisma.orgUnit.findMany({ where: { id: { in: ts.teams } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }) : Promise.resolve([]),
  ]);
  const ids = threads.map((t) => t.id);
  const teamProfiles = lead ? await prisma.profile.findMany({ where: { isActive: true, salesTeamId: { in: teams } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }) : [];
  const profileIds = [...new Set([...teamProfiles.map((p) => p.id), ...threads.flatMap((t) => (t.profileId ? [t.profileId] : []))])];
  const [delivery, holds] = await Promise.all([
    ids.length ? prisma.ticket.findMany({ where: { status: 'OPEN', type: 'REQUEST_DELIVERY', projectId: { in: ids } }, select: { projectId: true } }) : Promise.resolve([]),
    openHolds(prisma, profileIds),
  ]);
  const ready = new Set(delivery.map((d) => d.projectId));
  const holderOf = new Map(holds.map((h) => [h.profileId, { id: h.userId, name: h.user.fullName }]));

  const projects: BoardProject[] = threads
    .map((t) => {
      const o = t.currentOrder;
      const due = orderLate(o, now);
      const holder = t.profileId ? holderOf.get(t.profileId) : undefined;
      return {
        projectId: t.id,
        projectName: t.name,
        client: t.clientUserId,
        profileId: t.profileId,
        profileName: t.profileName,
        orderId: o?.id ?? null,
        orderNumber: o ? orderLabel(o) : null,
        stage: o?.opsStage ?? null,
        stageLabel: o ? STAGE_LABEL[o.opsStage] : null,
        waitingOn: t.group === 'WAITING_ON_ME' ? ('SALES' as const) : t.group === 'WAITING_ON_THEM' ? ('OPERATION' as const) : null,
        waitingSince: t.waitingSince,
        itemId: t.group === 'WAITING_ON_THEM' && t.tickets[0] ? (t.tickets[0].itemId ?? null) : (t.threadTurn?.latestItemId ?? null),
        deadlineAt: due.deadlineAt,
        late: due.late,
        lateMinutes: Math.floor(due.lateMs / 60_000),
        readyToDeliver: ready.has(t.id),
        clientIssue: t.tickets.length > 0,
        holderId: holder?.id ?? null,
        holderName: holder?.name ?? null,
      };
    })
    // Waiting on Sales first (oldest wait first), then late (longest first), then by due date.
    .sort(
      (a, b) =>
        Number(b.waitingOn === 'SALES') - Number(a.waitingOn === 'SALES') ||
        (a.waitingOn === 'SALES' ? (a.waitingSince?.getTime() ?? 0) - (b.waitingSince?.getTime() ?? 0) : 0) ||
        Number(b.late) - Number(a.late) ||
        b.lateMinutes - a.lateMinutes ||
        (a.deadlineAt?.getTime() ?? Infinity) - (b.deadlineAt?.getTime() ?? Infinity) ||
        a.projectName.localeCompare(b.projectName),
    );

  const ticketView = (t: SalesTicketRow) => ({
    ...ticketBrief(t, now),
    projectId: t.projectId,
    orderId: t.orderId,
    itemId: t.itemId,
    orderNumber: t.order ? orderLabel(t.order) : null,
    client: t.project.clientUserId,
    projectName: t.project.name,
    profileName: t.project.profileName,
  });
  const meetingsToday = meetings.map((m) => ({
    id: m.id,
    projectId: m.projectId,
    orderId: m.orderId,
    scheduledAt: m.scheduledAt,
    note: m.note,
    link: m.link,
    client: m.project?.clientUserId ?? null,
    projectName: m.project?.name ?? null,
    profileName: m.project?.profileName ?? null,
  }));
  const clientUpdatesDue = s.clientUpdatesDue.map(ticketView);

  let members: (Counted & { userId: string | null; name: string; onShift: boolean; profiles: { id: string; name: string }[] })[] = [];
  if (lead) {
    const rows = await prisma.membership.findMany({
      where: { unitId: { in: teams }, position: { in: ['MEMBER', 'DEPUTY'] }, user: { accountStatus: 'ACTIVE' } },
      select: { user: { select: { id: true, fullName: true } } },
    });
    const people = new Map<string, string>(rows.map((r) => [r.user.id, r.user.fullName]));
    const teamIds = new Set(teamProfiles.map((p) => p.id));
    for (const h of holds) if (teamIds.has(h.profileId)) people.set(h.userId, h.user.fullName);
    const sessions = people.size ? await prisma.shiftSession.findMany({ where: { userId: { in: [...people.keys()] }, endedAt: null }, select: { userId: true } }) : [];
    const onShift = new Set(sessions.map((x) => x.userId));
    members = [...people.entries()]
      .map(([userId, name]) => ({
        userId,
        name,
        onShift: onShift.has(userId),
        profiles: teamProfiles.filter((p) => holderOf.get(p.id)?.id === userId),
        ...countRows(projects.filter((r) => r.holderId === userId)),
      }))
      .sort((a, b) => Number(b.onShift) - Number(a.onShift) || b.projects - a.projects || a.name.localeCompare(b.name));
    // The cover row: projects on profiles nobody holds now, and the team profiles that are free.
    const free = projects.filter((r) => r.holderId === null);
    members.push({ userId: null, name: 'Nobody holds', onShift: false, profiles: teamProfiles.filter((p) => !holderOf.has(p.id)), ...countRows(free) });
  }

  const c = countRows(projects);
  return {
    lead,
    teams: units.map((u) => ({ teamId: u.id, name: u.name })),
    counts: {
      waitingOnMe: c.waitingOnMe,
      waitingOnOps: projects.filter((r) => r.waitingOn === 'OPERATION').length,
      readyToDeliver: c.readyToDeliver,
      clientIssues: c.clientIssues,
      meetingsToday: meetingsToday.length,
      late: c.late,
      clientUpdatesDue: clientUpdatesDue.length,
    },
    projects,
    meetingsToday,
    clientUpdatesDue,
    members,
  };
};

/** GET /work/sales-board?teamId= */
export const salesBoardHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const team = typeof req.query.teamId === 'string' ? idSchema.safeParse(req.query.teamId) : null;
  if (team && !team.success) throw new AppError(403, SALES_SCOPE_NOT_ALLOWED);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sales dashboard', data: await salesBoard(req.actor, req.orgTree, new Date(), team?.data) });
});
