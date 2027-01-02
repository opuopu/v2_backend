import type { Request } from 'express';
import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf, leadsTeam } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { opsLeadsOf } from '../Ticket/ticket.owner';
import { projectWhere } from '../Work/work.access';
import { assignedToWhere } from '../Work/work.assignees';
import { matchProjectType } from './flow.projectTypes';
import { buildRows, DUE_FIRST, hasOpenIssue, KAM_STATUS_LABEL, rowSelect, teamOf, type BuiltRow, type OrderRow, type Unit } from './flow.rows';
import { callerOf, flowCtx, headsOf, lineOfTeam, openIssueCount, opsLines, teamOrderWhere, type FlowRole } from './flow.scope';
import { raiseNoLineIssues, whyOf } from './flow.needsTeam';
import { openNotInTab, type NotInTab } from './flow.notInTab';
import { isDueSoon, isOpen, isOverdue, ISSUE_OPEN, OPEN_WHERE, statusOf, statusWhere, zeroCounts, type FlowCounts, type Person, type StatusKey } from './flow.step';

// ADR 0102: the dashboards of the Super Admin, the Viewer and the three Operation roles (GET /flow/overview).
// Every figure is counted from one light read of the caller's orders with the step function of flow.step.ts; the
// Orders page reads the same rule as a filter, so a figure equals the list it opens. A part the role does not have
// is an empty list.

export const OVERVIEW_NOT_ALLOWED = 'This dashboard is for Operation.';
const OVERVIEW_ROLES: readonly FlowRole[] = ['SUPER_ADMIN', 'VIEWER', 'OPS_MANAGER', 'OPS_LEADER', 'OPS_MEMBER'];
/** Assign cards on a dashboard; the count above them stays the full number and links to the Orders page. */
const CARD_LIMIT = 10;
const LIST_LIMIT = 200;

export type GroupRow = { id: string; name: string; lead: Person | null; open: number; inProgress: number; issues: number; overdue: number; inQc: number; delivered: number };
export type MemberRow = Omit<GroupRow, 'lead'> & { isLead: boolean; signIn: 'ACTIVE' | 'INVITED' | 'BLOCKED' };
type Tally = { open: number; inProgress: number; issues: number; overdue: number; inQc: number; delivered: number };
const zeroTally = (): Tally => ({ open: 0, inProgress: 0, issues: 0, overdue: 0, inQc: 0, delivered: 0 });

const lightSelect = {
  id: true,
  kamStatus: true,
  opsStage: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  assigneeId: true,
  assignees: { select: { userId: true } },
  deadlineAt: true,
  checklistConfirmedAt: true,
  project: { select: { teamId: true, serviceLineId: true, category: true, currentOrderId: true, extraTeams: { select: { teamId: true } }, issues: { where: { status: { in: [...ISSUE_OPEN] } }, take: 1, select: { id: true } } } },
} as const satisfies Prisma.OrderSelect;

/** The cells of the KAM row that read as remarks or notes, joined. */
const remarksOf = (values: unknown): string | null => {
  if (!values || typeof values !== 'object') return null;
  const text = Object.entries(values as Record<string, unknown>)
    .filter(([k, v]) => /remark|note|comment/i.test(k) && typeof v === 'string' && v.trim())
    .map(([, v]) => (v as string).trim())
    .join(' · ');
  return text || null;
};

/** The KAM facts an assign card shows next to the order. */
const kamFacts = async (rows: BuiltRow[]) => {
  const keys = rows.flatMap((b) => (b.order.sourceId && b.order.sheetRow !== null ? [{ sourceId: b.order.sourceId, sheetRow: b.order.sheetRow }] : []));
  const kam = keys.length ? await prisma.kamRow.findMany({ where: { OR: keys }, select: { sourceId: true, sheetRow: true, values: true } }) : [];
  const remarks = new Map(kam.map((k) => [`${k.sourceId}:${k.sheetRow}`, remarksOf(k.values)]));
  return (b: BuiltRow) => ({
    salesPerson: b.order.project.salesPerson?.fullName ?? null,
    sheetStatus: KAM_STATUS_LABEL[b.order.kamStatus],
    remarks: remarks.get(`${b.order.sourceId}:${b.order.sheetRow}`) ?? null,
  });
};

/** Per order, the team of the latest other order of the same client; only teams that are still active. One read for all. */
const earlierTeams = async (tree: OrgTree, rows: BuiltRow[]) => {
  const clients = [...new Set(rows.map((b) => b.order.project.clientUserId))];
  const others = clients.length
    ? await prisma.order.findMany({
        where: { project: { clientUserId: { in: clients } }, OR: [{ deliveredByTeamId: { not: null } }, { project: { teamId: { not: null } } }] },
        orderBy: [{ startDate: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        select: { id: true, deliveredByTeamId: true, deliveredBy: true, project: { select: { clientUserId: true, teamId: true } } },
      })
    : [];
  const found = others.flatMap((o) => {
    const teamId = teamOf(o);
    return teamId && tree.get(teamId)?.isActive ? [{ orderId: o.id, client: o.project.clientUserId, teamId }] : [];
  });
  const picked = new Map(
    rows.map((b) => [b.row.orderId, found.find((f) => f.client === b.order.project.clientUserId && f.orderId !== b.row.orderId)?.teamId]),
  );
  const ids = [...new Set([...picked.values()].flatMap((id) => (id ? [id] : [])))];
  const units = ids.length ? await prisma.orgUnit.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  return (b: BuiltRow): Unit | null => units.find((u) => u.id === picked.get(b.row.orderId)) ?? null;
};

export const overview = async (actor: Actor, tree: OrgTree, now: Date = new Date()) => {
  const ctx = await flowCtx(actor, tree, now);
  if (!OVERVIEW_ROLES.includes(ctx.role)) throw new AppError(403, OVERVIEW_NOT_ALLOWED);
  const { role } = ctx;
  const me = actor.id;

  const light = await prisma.order.findMany({ where: ctx.where, select: lightSelect });
  const needsLine = role === 'SUPER_ADMIN' || role === 'VIEWER';
  const matcher = needsLine && light.some((o) => !teamOf(o)) ? await ctx.matcher() : null;
  // 2026-12-30: an open order that needs a team and whose service maps to no service line (or several) raises a sync issue.
  if (matcher) {
    const noLine = light.filter((o) => !teamOf(o) && isOpen(o) && !matcher.lineOf(o.project)).map((o) => o.id);
    if (noLine.length) {
      const rows = await prisma.order.findMany({ where: { id: { in: noLine } }, select: { sourceId: true, sheetRow: true, orderNumber: true, orderKey: true, project: { select: { category: true } } } });
      await raiseNoLineIssues(rows.map((r) => ({ ...r, category: r.project.category })));
    }
  }

  const counts: FlowCounts = zeroCounts();
  const total = zeroTally();
  let dueSoon = 0;
  const byLine = new Map<string, Tally>();
  const byTeam = new Map<string, Tally>();
  const byPerson = new Map<string, Tally>();
  const bump = (map: Map<string, Tally>, key: string | null, f: (t: Tally) => void) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, zeroTally());
    f(map.get(key)!);
  };
  for (const o of light) {
    const teamId = teamOf(o);
    const status: StatusKey = statusOf({ ...o, teamId });
    if (status === 'cancelled') continue;
    counts[status] += 1;
    const overdue = isOverdue(o, now);
    if (isDueSoon(o, now)) dueSoon += 1;
    const issue = hasOpenIssue(o);
    const lineId = teamId ? (lineOfTeam(tree, teamId) ?? o.project.serviceLineId) : (matcher?.lineOf(o.project) ?? null);
    const add = (t: Tally) => {
      if (status === 'delivered') t.delivered += 1;
      else t.open += 1;
      if (status === 'inProgress') t.inProgress += 1;
      if (status === 'inQc') t.inQc += 1;
      if (overdue) t.overdue += 1;
      if (issue) t.issues += 1;
    };
    add(total);
    bump(byLine, lineId, add);
    bump(byTeam, teamId, add);
    // ADR 0142: the order also counts for each extra Operation team of its project; the totals above count it once.
    for (const id of new Set(o.project.extraTeams.map((t) => t.teamId))) if (id !== teamId) bump(byTeam, id, add);
    // ADR 0155: the order counts for each of its members.
    for (const id of new Set([...o.assignees.map((a) => a.userId), ...(o.assigneeId ? [o.assigneeId] : [])])) bump(byPerson, id, add);
  }

  const out = {
    role,
    scope: [] as string[],
    counts,
    overdue: total.overdue,
    dueSoon,
    openIssues: await openIssueCount(ctx.scope),
    whoHasWork: [] as OrderRow[],
    openTotal: total.open,
    serviceLines: [] as GroupRow[],
    teams: [] as GroupRow[],
    members: [] as MemberRow[],
    assignTeam: [] as (OrderRow & { salesPerson: string | null; sheetStatus: string; remarks: string | null; projectTypeId: string | null; deliveredBy: string | null; earlierTeam: Unit | null; why: string; sheetRow: number | null })[],
    assignMember: [] as (OrderRow & { salesPerson: string | null; sheetStatus: string; remarks: string | null; members: (Person & { inProgress: number })[]; otherTeams: { teamId: string; teamName: string }[] })[],
    issuesToResolve: [] as { issueId: string; projectId: string; title: string; client: string; orderNumber: string; at: string }[],
    nextSteps: [] as { orderId: string; projectId: string; client: string; orderNumber: string | null; text: string; urgent: boolean }[],
    myOrders: [] as OrderRow[],
    /** Operations Manager only: the teams they also head as Lead, with the Lead counts of those teams; null otherwise. */
    lead: null as { teams: Unit[]; needsMember: number; inQc: number } | null,
    /** ADR 0147, Super Admin only: open orders last synced from an older tab; null for every other role. */
    notInTab: null as NotInTab | null,
  };
  const names = async (ids: string[]): Promise<Unit[]> => (ids.length ? prisma.orgUnit.findMany({ where: { id: { in: ids } }, orderBy: { name: 'asc' }, select: { id: true, name: true } }) : []);
  const group = (u: Unit, lead: Person | null, t: Tally | undefined): GroupRow => ({ id: u.id, name: u.name, lead, ...(t ?? zeroTally()) });

  if (role === 'SUPER_ADMIN' || role === 'VIEWER') {
    const lineIds = opsLines(tree);
    const [units, heads, work] = await Promise.all([
      names(lineIds),
      headsOf(lineIds),
      prisma.order.findMany({ where: { AND: [ctx.where, OPEN_WHERE] }, orderBy: DUE_FIRST, take: 10, select: rowSelect }),
    ]);
    out.serviceLines = units.map((u) => group(u, heads.get(u.id) ?? null, byLine.get(u.id)));
    out.whoHasWork = (await buildRows(ctx, work)).map((b) => b.row);
    if (role === 'SUPER_ADMIN') out.notInTab = await openNotInTab();
  }

  if (role === 'OPS_MANAGER') {
    const teamIds = [...ctx.scope.opsManagedTeams].filter((t) => tree.get(t)?.isActive);
    const [lines, units, leads] = await Promise.all([names(ctx.lines), names(teamIds), opsLeadsOf(prisma, teamIds, now)]);
    out.scope = lines.map((l) => l.name);
    out.teams = units.map((u) => {
      const lead = leads.get(u.id);
      return group(u, lead ? { id: lead.id, name: lead.fullName } : null, byTeam.get(u.id));
    });
  }

  // "Needs a team": the Operations Manager sees the open orders of their own service line (flow.scope.ts); the Super
  // Admin sees all, including those whose service has no service line (2026-12-30).
  if (role === 'OPS_MANAGER' || role === 'SUPER_ADMIN') {
    const [waiting, types] = await Promise.all([
      prisma.order.findMany({ where: { AND: [ctx.where, statusWhere('needsTeam')] }, orderBy: DUE_FIRST, take: CARD_LIMIT, select: rowSelect }),
      prisma.projectType.findMany({ where: { isActive: true }, select: { id: true, matchWords: true, isCommon: true } }),
    ]);
    const built = await buildRows(ctx, waiting);
    const [facts, earlier, lineMatcher] = await Promise.all([kamFacts(built), earlierTeams(tree, built), ctx.matcher()]);
    out.assignTeam = built.map((b) => {
      const earlierTeam = earlier(b);
      const deliveredBy = b.order.deliveredBy?.trim() || null;
      return {
        ...b.row,
        ...facts(b),
        projectTypeId: b.order.projectTypeId ?? matchProjectType(types, b.order.project.category)?.id ?? null,
        deliveredBy,
        earlierTeam,
        why: whyOf({ hasLine: !!lineMatcher.lineOf(b.order.project), category: b.order.project.category, deliveredBy, earlierTeam }),
        sheetRow: b.order.sheetRow,
      };
    });
  }

  // ADR 0102 §16: the Leader resolves the issues of the team; a member only sees the ones on their own orders.
  const openIssuesOf = async (orders: Prisma.OrderWhereInput) =>
    (
      await prisma.issueEntry.findMany({
        where: { status: { in: [...ISSUE_OPEN] }, project: { AND: [projectWhere(ctx.scope), { orders: { some: orders } }] } },
        orderBy: { createdAt: 'asc' },
        take: LIST_LIMIT,
        select: { id: true, projectId: true, summary: true, clientName: true, orderNumber: true, createdAt: true },
      })
    ).flatMap((i) => (i.projectId ? [{ issueId: i.id, projectId: i.projectId, title: i.summary, client: i.clientName, orderNumber: i.orderNumber, at: i.createdAt.toISOString() }] : []));

  // The Lead part of a team's dashboard: its issues, its orders waiting for a member and its people.
  const fillLead = async (teamIds: string[]): Promise<Unit[]> => {
    const [units, people, waiting, issues] = await Promise.all([
      names(teamIds),
      prisma.membership.findMany({
        where: { unitId: { in: teamIds }, user: { deletedAt: null } },
        orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
        select: { unitId: true, position: true, user: { select: { id: true, fullName: true, accountStatus: true } } },
      }),
      prisma.order.findMany({ where: { AND: [ctx.where, teamOrderWhere(teamIds), statusWhere('needsMember')] }, orderBy: DUE_FIRST, take: CARD_LIMIT, select: rowSelect }),
      openIssuesOf({ AND: [teamOrderWhere(teamIds), { currentFor: { some: {} } }] }),
    ]);
    out.issuesToResolve = issues;
    const seen = new Map<string, MemberRow>();
    for (const m of people) {
      const row = seen.get(m.user.id);
      const isLead = m.position === 'HEAD';
      if (row) row.isLead = row.isLead || isLead;
      else seen.set(m.user.id, { id: m.user.id, name: m.user.fullName, isLead, signIn: m.user.accountStatus, ...(byPerson.get(m.user.id) ?? zeroTally()) });
    }
    out.members = [...seen.values()].sort((a, b) => Number(b.isLead) - Number(a.isLead) || a.name.localeCompare(b.name)).slice(0, LIST_LIMIT);
    const built = await buildRows(ctx, waiting);
    const facts = await kamFacts(built);
    out.assignMember = built.map((b) => {
      const teamId = teamOf(b.order);
      const members = people
        .filter((m) => m.unitId === teamId && m.user.accountStatus === 'ACTIVE')
        .map((m) => ({ id: m.user.id, name: m.user.fullName, inProgress: byPerson.get(m.user.id)?.inProgress ?? 0 }))
        .sort((a, b) => a.inProgress - b.inProgress || a.name.localeCompare(b.name));
      // ADR 0157: the order's teams this dashboard does not lead (another Manager's team): a header only, no members.
      const otherTeams = b.row.teams.filter((t) => !teamIds.includes(t.id)).map((t) => ({ teamId: t.id, teamName: t.name }));
      return { ...b.row, ...facts(b), members, otherTeams };
    });
    return units;
  };

  if (role === 'OPS_LEADER') {
    out.scope = (await fillLead(ctx.boardTeams)).map((u) => u.name);
  }

  // A Manager who is also the Lead (Head) of a team, inside or outside their own line, gets that team's Lead parts on
  // the Manager dashboard: issues to resolve, orders to give a member, its people and its backup. Only teams they head.
  if (role === 'OPS_MANAGER') {
    const headed = actor.memberships.filter((m) => leadsTeam(actor, tree, m.unitId) && tree.get(m.unitId)?.isActive && departmentKindOf(tree, m.unitId) === 'OPERATION').map((m) => m.unitId);
    const leadIds = [...new Set(headed)];
    if (leadIds.length) {
      const units = await fillLead(leadIds);
      const led = new Set(leadIds);
      // The same team rule as the cards (teamOrderWhere), so the number equals the list it opens.
      const mine = (o: (typeof light)[number]) => led.has(teamOf(o) ?? '');
      out.lead = {
        teams: units,
        needsMember: light.filter((o) => mine(o) && statusOf({ ...o, teamId: teamOf(o) }) === 'needsMember').length,
        inQc: light.filter((o) => mine(o) && statusOf({ ...o, teamId: teamOf(o) }) === 'inQc').length,
      };
      // A team they head outside their line is listed with the teams they manage.
      const extra = units.filter((u) => !out.teams.some((t) => t.id === u.id));
      if (extra.length) {
        const leads = await opsLeadsOf(prisma, extra.map((u) => u.id), now);
        out.teams.push(...extra.map((u) => {
          const lead = leads.get(u.id);
          return group(u, lead ? { id: lead.id, name: lead.fullName } : null, byTeam.get(u.id));
        }));
      }
    }
  }

  if (role === 'OPS_MEMBER') {
    const [units, mine, issues] = await Promise.all([
      names([...ctx.scope.opsTeams]),
      prisma.order.findMany({ where: { AND: [ctx.where, OPEN_WHERE] }, orderBy: DUE_FIRST, take: LIST_LIMIT, select: rowSelect }),
      openIssuesOf(assignedToWhere(me)),
    ]);
    out.scope = units.map((u) => u.name);
    const built = await buildRows(ctx, mine);
    out.myOrders = built.map((b) => b.row);
    out.nextSteps = built
      .filter((b) => b.flow.withIds.includes(me))
      .map((b) => ({ orderId: b.row.orderId, projectId: b.row.projectId, client: b.row.client, orderNumber: b.row.orderNumber, text: b.flow.nextStep, urgent: b.flow.urgent }))
      .sort((a, b) => Number(b.urgent) - Number(a.urgent))
      .slice(0, LIST_LIMIT);
    out.issuesToResolve = issues;
  }

  return out;
};

/** GET /flow/overview */
export const overviewHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Overview', data: await overview(actor, tree) });
});
