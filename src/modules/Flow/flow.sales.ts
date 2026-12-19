import type { Request } from 'express';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { dhakaDay } from '../Ticket/ticket.owner';
import { projectWhere } from '../Work/work.access';
import { notHeldWhere } from '../Work/work.qcgate';
import { buildRows, DUE_FIRST, rowSelect, type OrderRow } from './flow.rows';
import { callerOf, flowCtx, openIssueCount } from './flow.scope';
import { OPEN_ISSUE_WHERE, OPEN_WHERE, statusWhere } from './flow.step';

// ADR 0102: the Sales dashboard (GET /flow/sales-overview). A member reads the orders of the profiles they hold now,
// a Leader those of the Sales teams they lead: the scope of flow.scope.ts, which is the rule that opens a project.
// Each figure is the length of the list under it. A member gets no team table and no free profiles. A message Operation
// still holds for QC is never read here, so it cannot show as a preview.

export const SALES_ONLY = 'This dashboard is for Sales.';
const HOUR = 60 * 60 * 1000;
const PREVIEW = 140;
const MY_ORDERS = 200;

export const salesOverview = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  const ctx = await flowCtx(actor, tree, now);
  if (ctx.role !== 'SALES_MEMBER' && ctx.role !== 'SALES_LEADER') throw new AppError(403, SALES_ONLY);
  const lead = ctx.role === 'SALES_LEADER';
  const me = actor.id;
  const ledTeams = [...ctx.scope.salesTeams].filter((t) => !ctx.scope.salesMemberTeams.has(t));
  const dayStart = new Date(dhakaDay(now).getTime() - 6 * HOUR);

  const [session, ready, waiting, issues, mine, meetingsToday, teamProfiles, openIssues] = await Promise.all([
    prisma.shiftSession.findFirst({ where: { userId: me, endedAt: null }, orderBy: { startedAt: 'desc' }, select: { plannedEndAt: true, shift: { select: { name: true } } } }),
    prisma.order.findMany({ where: { AND: [ctx.where, statusWhere('readyToSend')] }, orderBy: DUE_FIRST, select: rowSelect }),
    // The thread waits on Sales: shown on the project's current order.
    prisma.order.findMany({ where: { AND: [ctx.where, { currentFor: { some: {} }, project: { threadTurn: { side: 'SALES' } } }] }, orderBy: DUE_FIRST, select: rowSelect }),
    prisma.order.findMany({ where: { AND: [ctx.where, OPEN_ISSUE_WHERE] }, select: { project: { select: { profileId: true } } } }),
    lead ? Promise.resolve([]) : prisma.order.findMany({ where: { AND: [ctx.where, OPEN_WHERE] }, orderBy: DUE_FIRST, take: MY_ORDERS, select: rowSelect }),
    prisma.updateMeeting.count({ where: { cancelledAt: null, scheduledAt: { gte: now, lt: new Date(dayStart.getTime() + 24 * HOUR) }, project: projectWhere(ctx.scope) } }),
    lead ? prisma.profile.findMany({ where: { isActive: true, salesTeamId: { in: ledTeams } }, orderBy: { name: 'asc' }, select: { id: true, name: true } }) : Promise.resolve([]),
    openIssueCount(ctx.scope),
  ]);

  const waitingIds = waiting.map((o) => o.projectId);
  const turns = waitingIds.length ? await prisma.threadTurn.findMany({ where: { projectId: { in: waitingIds } }, select: { projectId: true, since: true, latestItemId: true, activityAt: true } }) : [];
  const itemIds = turns.flatMap((t) => (t.latestItemId ? [t.latestItemId] : []));
  // Never a message still held for QC, and never a cancelled one.
  const items = itemIds.length ? await prisma.workItem.findMany({ where: { AND: [{ id: { in: itemIds }, cancelledAt: null }, notHeldWhere] }, select: { id: true, body: true, updateType: true, kind: true } }) : [];
  const turnOf = new Map(turns.map((t) => [t.projectId, t]));
  const bodyOf = new Map(items.map((i) => [i.id, i.body]));
  const deliveryItems = new Set(items.filter((i) => i.updateType === 'DELIVERY' || i.kind === 'REQUEST_DELIVERY').map((i) => i.id));

  const [readyAll, waitingAll, myRows] = await Promise.all([buildRows(ctx, ready), buildRows(ctx, waiting), buildRows(ctx, mine)]);
  // ADR 0102 §15: a delivery already marked as sent needs nothing more, and one to send is in Ready to send, not twice.
  const readyRows = readyAll.filter((b) => !b.row.sent);
  const waitingRows = waitingAll.filter((b) => {
    const latest = turnOf.get(b.row.projectId)?.latestItemId;
    return !(b.row.status === 'readyToSend' && latest && deliveryItems.has(latest));
  });
  const waitingList: (OrderRow & { since: string; preview: string })[] = waitingRows
    .map((b) => {
      const turn = turnOf.get(b.row.projectId);
      const body = (turn?.latestItemId ? bodyOf.get(turn.latestItemId) : undefined) ?? '';
      const text = body.replace(/\s+/g, ' ').trim();
      return { ...b.row, since: (turn?.since ?? turn?.activityAt ?? now).toISOString(), preview: text.length > PREVIEW ? `${text.slice(0, PREVIEW - 1)}…` : text };
    })
    .sort((a, b) => a.since.localeCompare(b.since));

  // Who holds which profile now. A member reads only their own holds; a Leader those on their teams' profiles.
  const holds = await prisma.profileHold.findMany({
    where: lead ? { endedAt: null, profileId: { in: teamProfiles.map((p) => p.id) } } : { endedAt: null, userId: me },
    select: { profileId: true, userId: true },
  });

  let members: { id: string; name: string; onShift: string | null; profiles: number; waiting: number; readyToSend: number; openIssues: number }[] = [];
  let freeProfiles: { id: string; name: string; waiting: number }[] = [];
  if (lead) {
    const holderOf = new Map(holds.map((h) => [h.profileId, h.userId]));
    const people = await prisma.membership.findMany({
      where: { unitId: { in: ledTeams }, position: { in: ['MEMBER', 'DEPUTY'] }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
      select: { user: { select: { id: true, fullName: true } } },
    });
    const byId = new Map(people.map((p) => [p.user.id, p.user.fullName]));
    const sessions = byId.size ? await prisma.shiftSession.findMany({ where: { userId: { in: [...byId.keys()] }, endedAt: null }, select: { userId: true, shift: { select: { name: true } } } }) : [];
    const shiftOf = new Map(sessions.map((s) => [s.userId, s.shift.name]));
    const countFor = (userId: string | null, profileIds: (string | null)[]) => profileIds.filter((p) => !!p && (holderOf.get(p) ?? null) === userId).length;
    const waitingProfiles = waitingRows.map((b) => b.order.project.profileId);
    const readyProfiles = readyRows.map((b) => b.order.project.profileId);
    const issueProfiles = issues.map((o) => o.project.profileId);
    members = [...byId.entries()]
      .map(([id, name]) => ({
        id,
        name,
        onShift: shiftOf.get(id) ?? null,
        profiles: holds.filter((h) => h.userId === id).length,
        waiting: countFor(id, waitingProfiles),
        readyToSend: countFor(id, readyProfiles),
        openIssues: countFor(id, issueProfiles),
      }))
      .sort((a, b) => Number(!!b.onShift) - Number(!!a.onShift) || a.name.localeCompare(b.name));
    freeProfiles = teamProfiles.filter((p) => !holderOf.has(p.id)).map((p) => ({ id: p.id, name: p.name, waiting: waitingProfiles.filter((x) => x === p.id).length }));
  }

  return {
    role: ctx.role,
    shift: session ? { name: session.shift.name, endsAt: session.plannedEndAt.toISOString() } : null,
    profilesHeld: holds.length,
    openIssues,
    waitingForMe: waitingList.length,
    readyToSend: readyRows.length,
    meetingsToday,
    readyToSendList: readyRows.map((b) => b.row),
    waitingList,
    myOrders: myRows.map((b) => b.row),
    members,
    freeProfiles,
  };
};

/** GET /flow/sales-overview */
export const salesOverviewHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sales overview', data: await salesOverview(actor, tree) });
});
