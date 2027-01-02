import { orderTeamId } from '../Work/work.orderTeam';
import type { Prisma, ProjectStatus } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { opsLeadsOf, salesLeadsOf } from '../Ticket/ticket.owner';
import { headsOf, lineOfTeam, type FlowCtx } from './flow.scope';
import { isSuperAdmin } from '../../authz/rules';
import { hidesBdtOrderId, isBdtProject } from '../Work/work.access';
import { isTeamless } from '../Work/work.deleteThread';
import { assigneesByOrder } from '../Work/work.assignees';
import { flowOf, isOverdue, ISSUE_OPEN, statusOf, type Flow, type Person, type StatusKey, type Step } from './flow.step';

// ADR 0102: one order as every version 2 list shows it (`OrderRow` of the API contract). `buildRows` reads the people,
// the checklist and the names for a whole page in a fixed number of queries, never one per row. No amounts.

export type Unit = { id: string; name: string };
export type OrderRow = {
  orderId: string;
  projectId: string;
  orderNumber: string | null;
  client: string;
  profile: string;
  /** ADR 0104: added by BDT. */
  bdt: boolean;
  service: string;
  phase: string | null;
  serviceLine: Unit | null;
  team: Unit | null;
  /** ADR 0142: every Operation team of the order, main team first; empty while it has none. */
  teams: Unit[];
  assignee: Person | null;
  /** ADR 0155: every member of the order, earliest first; `assignee` is the first of them. */
  assignees: Person[];
  dueAt: string | null;
  /** The day the order came in, YYYY-MM-DD. */
  orderDate: string | null;
  overdue: boolean;
  step: Step;
  status: StatusKey;
  /** Ready to send, and Sales already marked it as sent to the client. */
  sent: boolean;
  stepLabel: string;
  progress: { done: number; total: number } | null;
  openIssue: boolean;
  withPerson: Person | null;
  nextStep: string;
  /** ADR 0109: the Super Admin may delete the whole thread, as none of its orders has a team. */
  canDelete: boolean;
};

export const KAM_STATUS_LABEL: Record<ProjectStatus, string> = { NRA: 'NRA', WIP: 'WIP', DELIVERED: 'Delivered', REVISION: 'Revision', MAINTENANCE: 'Maintenance', ISSUES: 'Issues', CANCELLED: 'Cancelled' };

export const rowSelect = {
  id: true,
  valueCents: true,
  projectId: true,
  orderNumber: true,
  kamStatus: true,
  opsStage: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  assigneeId: true,
  assignedAt: true,
  deadlineAt: true,
  startDate: true,
  checklistConfirmedAt: true,
  projectTypeId: true,
  instructionUrl: true,
  lastSyncedAt: true,
  sourceId: true,
  sheetRow: true,
  assignee: { select: { id: true, fullName: true } },
  project: {
    select: {
      orderNumber: true,
      status: true,
      clientUserId: true,
      profileName: true,
      profileId: true,
      category: true,
      teamId: true,
      serviceLineId: true,
      currentOrderId: true,
      instructionUrl: true,
      orderLink: true,
      lastSyncedAt: true,
      salesPerson: { select: { fullName: true } },
      profile: { select: { name: true, salesTeamId: true } },
      // ADR 0142: the project's extra Operation teams, oldest first.
      extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true, team: { select: { name: true } } } },
      issues: { where: { status: { in: [...ISSUE_OPEN] } }, orderBy: { createdAt: 'asc' }, select: { id: true, summary: true, status: true } },
    },
  },
} as const satisfies Prisma.OrderSelect;
export type RowOrder = Prisma.OrderGetPayload<{ select: typeof rowSelect }>;

/** The service, with the word Maintenance for maintenance work. */
const serviceText = (o: Pick<RowOrder, 'kamStatus' | 'project'>): string =>
  [o.project.category, o.kamStatus === 'MAINTENANCE' || o.project.status === 'MAINTENANCE' ? 'Maintenance' : null].filter(Boolean).join(' · ');

/** The order's Operation team, as the step rule reads it. */
export const teamOf = orderTeamId;
export const hasOpenIssue = (o: Pick<RowOrder, 'id' | 'kamStatus'> & { project: { currentOrderId: string | null; issues: unknown[] } }) =>
  o.kamStatus !== 'CANCELLED' && o.project.currentOrderId === o.id && o.project.issues.length > 0;

/**
 * ADR 0102 §15: the orders waiting at Send that Sales marked as sent. A mark counts only when it is newer than the last
 * QC pass, so a corrected delivery has to be sent again, and newer than the move to Send: a BDT order has no QC, and
 * an update Sales marked as sent before the Delivery says nothing about the Delivery.
 */
export const sentOrderIds = async (orders: Pick<RowOrder, 'id' | 'opsStage'>[]): Promise<Set<string>> => {
  const ids = orders.filter((o) => o.opsStage === 'DELIVERY_REQUESTED').map((o) => o.id);
  if (ids.length === 0) return new Set();
  const events = await prisma.workEvent.findMany({
    where: { orderId: { in: ids }, OR: [{ type: 'QC_PASSED' }, { type: 'STAGE_CHANGED', meta: { path: ['to'], equals: 'DELIVERY_REQUESTED' } }, { type: 'TURN_CLEARED', meta: { path: ['how'], equals: 'SENT_TO_CLIENT' } }] },
    orderBy: { id: 'asc' },
    select: { orderId: true, type: true },
  });
  const last = new Map(events.map((e) => [e.orderId!, e.type]));
  return new Set(ids.filter((id) => last.get(id) === 'TURN_CLEARED'));
};

export type BuiltRow = { row: OrderRow; flow: Flow; order: RowOrder; people: { manager: Person | null; leader: Person | null; assignee: Person | null; sales: Person | null; assignees: Person[] }; siblings: { id: string; orderNumber: string | null; status: StatusKey }[] };

const person = (u: { id: string; fullName: string } | null | undefined): Person | null => (u ? { id: u.id, name: u.fullName } : null);

export const buildRows = async (ctx: FlowCtx, orders: RowOrder[]): Promise<BuiltRow[]> => {
  if (orders.length === 0) return [];
  const ids = orders.map((o) => o.id);
  const teamIds = [...new Set(orders.flatMap((o) => (teamOf(o) ? [teamOf(o)!] : [])))];
  const matcher = orders.some((o) => !teamOf(o)) ? await ctx.matcher() : null;
  const lineFor = (o: RowOrder): string | null => (teamOf(o) ? (lineOfTeam(ctx.tree, teamOf(o)) ?? o.project.serviceLineId) : (matcher?.lineOf(o.project) ?? null));
  const lineIds = [...new Set(orders.flatMap((o) => (lineFor(o) ? [lineFor(o)!] : [])))];
  const profileIds = [...new Set(orders.flatMap((o) => (o.project.profileId ? [o.project.profileId] : [])))];
  const salesTeams = [...new Set(orders.flatMap((o) => (o.project.profile?.salesTeamId ? [o.project.profile.salesTeamId] : [])))];
  const projectIds = [...new Set(orders.map((o) => o.projectId))];

  const [tasks, leaders, managers, holds, salesLeads, units, family, sentIds, members] = await Promise.all([
    prisma.orderTask.findMany({ where: { orderId: { in: ids } }, orderBy: [{ orderId: 'asc' }, { position: 'asc' }], select: { orderId: true, task: true, dueDate: true, doneAt: true } }),
    opsLeadsOf(prisma, teamIds, ctx.now),
    headsOf(lineIds),
    profileIds.length
      ? prisma.profileHold.findMany({ where: { profileId: { in: profileIds }, endedAt: null }, orderBy: { startedAt: 'desc' }, select: { profileId: true, user: { select: { id: true, fullName: true } } } })
      : Promise.resolve([]),
    salesLeadsOf(prisma, salesTeams),
    prisma.orgUnit.findMany({ where: { id: { in: [...teamIds, ...lineIds] } }, select: { id: true, name: true } }),
    prisma.order.findMany({ where: { projectId: { in: projectIds } }, orderBy: [{ startDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }], select: { id: true, projectId: true, orderNumber: true, kamStatus: true, opsStage: true, deliveredByTeamId: true, deliveredBy: true, assigneeId: true, checklistConfirmedAt: true } }),
    sentOrderIds(orders),
    assigneesByOrder(prisma, ids),
  ]);
  const tasksOf = new Map<string, typeof tasks>();
  for (const t of tasks) tasksOf.set(t.orderId, [...(tasksOf.get(t.orderId) ?? []), t]);
  const holderOf = new Map<string, Person>();
  for (const h of holds) if (!holderOf.has(h.profileId)) holderOf.set(h.profileId, { id: h.user.id, name: h.user.fullName });
  const unit = (id: string | null): Unit | null => {
    const u = id ? units.find((x) => x.id === id) : undefined;
    return u ? { id: u.id, name: u.name } : null;
  };
  const familyOf = new Map<string, typeof family>();
  for (const f of family) familyOf.set(f.projectId, [...(familyOf.get(f.projectId) ?? []), f]);

  return orders.map((o) => {
    const teamId = teamOf(o);
    const lineId = lineFor(o);
    const salesTeamId = o.project.profile?.salesTeamId ?? null;
    const people = {
      manager: lineId ? (managers.get(lineId) ?? null) : null,
      leader: teamId ? person(leaders.get(teamId)) : null,
      assignee: person(o.assignee),
      assignees: members.get(o.id) ?? (o.assignee ? [person(o.assignee)!] : []),
      sales: (o.project.profileId ? holderOf.get(o.project.profileId) : undefined) ?? person(salesTeamId ? salesLeads.get(salesTeamId)?.[0] : null),
    };
    const openIssue = hasOpenIssue(o);
    const flow = flowOf({ kamStatus: o.kamStatus, opsStage: o.opsStage, teamId, assigneeId: o.assigneeId, checklistConfirmedAt: o.checklistConfirmedAt, tasks: tasksOf.get(o.id) ?? [], sent: sentIds.has(o.id), openIssue, issueStarted: o.project.issues.every((i) => i.status === 'WIP'), people });
    const siblings = (familyOf.get(o.projectId) ?? []).map((s) => ({ id: s.id, orderNumber: s.orderNumber, status: statusOf({ ...s, teamId: teamOf({ ...s, project: o.project }) }) }));
    const at = siblings.findIndex((s) => s.id === o.id);
    const row: OrderRow = {
      orderId: o.id,
      projectId: o.projectId,
      orderNumber: hidesBdtOrderId(ctx.scope, { teamId }) ? null : (o.orderNumber ?? o.project.orderNumber ?? null),
      bdt: isBdtProject(ctx.scope, { teamId }),
      client: o.project.clientUserId,
      // The portal's own spelling; the sheet's only while no portal profile matches.
      profile: o.project.profile?.name ?? o.project.profileName,
      service: serviceText(o),
      phase: siblings.length > 1 && at >= 0 ? `Order ${at + 1} of ${siblings.length}` : null,
      serviceLine: unit(lineId),
      team: unit(teamId),
      teams: teamId ? [unit(teamId), ...o.project.extraTeams.filter((t) => t.teamId !== teamId).map((t) => ({ id: t.teamId, name: t.team.name }))].filter((u): u is Unit => !!u) : [],
      assignee: people.assignee,
      assignees: people.assignees,
      dueAt: o.deadlineAt ? o.deadlineAt.toISOString() : null,
      orderDate: o.startDate ? o.startDate.toISOString().slice(0, 10) : null,
      overdue: isOverdue(o, ctx.now),
      step: flow.step,
      status: flow.status,
      sent: flow.status === 'readyToSend' && sentIds.has(o.id),
      stepLabel: flow.stepLabel,
      progress: flow.progress,
      openIssue,
      withPerson: flow.withPerson,
      nextStep: flow.nextStep,
      canDelete: isSuperAdmin(ctx.actor) && isTeamless(o.project.teamId, familyOf.get(o.projectId) ?? []),
    };
    return { row, flow, order: o, people, siblings };
  });
};

/** Soonest due first; orders with no date last. */
export const DUE_FIRST: Prisma.OrderOrderByWithRelationInput[] = [{ deadlineAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }];
