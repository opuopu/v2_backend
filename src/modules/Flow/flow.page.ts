import type { Request } from 'express';
import { z } from 'zod';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { canLeadTeam, extraTeamLedBy, isManagerAbove } from '../Work/work.assign';
import { hidesBdtOrderId, isBdtProject } from '../Work/work.access';
import { loadProject } from '../Work/work.service';
import { buildRows, KAM_STATUS_LABEL, rowSelect, teamOf } from './flow.rows';
import { callerOf, flowCtx } from './flow.scope';
import { isOpen, statusWhere, STEP_LABEL, STEPS, type Step } from './flow.step';
import { mayAssignTeam, TEAM_NOT_ALLOWED } from './flow.team';
import { mayManageTasks } from './flow.checklist';
import { mayWorkOnOrder } from './flow.files';
import { isClosedStage } from '../Work/work.stage';

// ADR 0102: the header of the order page (GET /flow/projects/:projectId?orderId=). Opening it is opening the project:
// the existing rule (`loadProject`) answers first, so nobody reads a header of a project they cannot open. The page
// shows the project's current order; `orderId` picks another order of the same project. No amounts, but for a BDT order.

export const ORDER_NOT_FOUND = 'Order not found';
const uuid = z.string().uuid();

export const orderPage = async (actor: Actor, tree: OrgTree, projectId: string, orderId?: string, now: Date = new Date()) => {
  const ctx = await flowCtx(actor, tree, now);
  const project = await loadProject(ctx.scope, projectId, { noTeam: true }).catch(async (err: unknown) => {
    // A Needs-a-team order of another line is refused as not allowed, not as missing (2026-12-30).
    const needsTeam = ctx.scope.opsManager && err instanceof AppError && err.statusCode === 404 && (await prisma.order.count({ where: { AND: [{ projectId }, statusWhere('needsTeam')] } }));
    throw needsTeam ? new AppError(403, TEAM_NOT_ALLOWED) : err;
  });
  // The asked order of this project, else its current order; a project that has none set shows its newest.
  const currentId = orderId ?? (await prisma.project.findUnique({ where: { id: project.id }, select: { currentOrderId: true } }))?.currentOrderId ?? null;
  const order = await prisma.order.findFirst({
    where: { projectId: project.id, ...(currentId ? { id: currentId } : {}) },
    orderBy: [{ startDate: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    select: rowSelect,
  });
  if (!order) throw new AppError(404, ORDER_NOT_FOUND);
  // 2026-12-30: an open order that needs a team opens for an Operations Manager only when its one service line is theirs.
  if (ctx.scope.opsManager && actor.systemRole !== 'SUPER_ADMIN' && !teamOf(order) && isOpen(order)) {
    const line = (await ctx.matcher()).lineOf(order.project);
    if (!line || !ctx.lines.includes(line)) throw new AppError(403, TEAM_NOT_ALLOWED);
  }

  const [built] = await buildRows(ctx, [order]);
  const { row, flow, people, siblings } = built;
  const teamId = teamOf(order);
  const writer = isWriter(actor);
  const bdt = isBdtProject(ctx.scope, { teamId });
  const open = isOpen(order);
  // The checklist and files flags are the rule of their own endpoints (flow.files.ts).
  const [leads, assignsTeam, may, tasks] = await Promise.all([
    // ADR 0142: the Leader of an extra team leads the order for their own team too.
    writer && teamId
      ? canLeadTeam(actor, tree, teamId, now).then(async (yes) => yes || !!(await extraTeamLedBy(actor, tree, order.project.extraTeams.map((t) => t.teamId).filter((t) => t !== teamId), now)))
      : Promise.resolve(false),
    open ? mayAssignTeam(ctx, order) : Promise.resolve(false),
    mayWorkOnOrder(actor, tree, order, now),
    // ADR 0134: the project's helpers manage the task list too.
    mayManageTasks(actor, tree, order, now),
  ]);
  const closed = isClosedStage(order.opsStage);
  const confirmed = !!order.checklistConfirmedAt;
  // ADR 0104: a BDT order has no team, member, checklist or QC step.
  const steps = bdt ? STEPS.filter((s) => s === 'RECEIVED' || s === 'WORK' || s === 'SEND' || s === 'DELIVERED') : STEPS;
  const now_ = flow.status === 'cancelled' ? -1 : steps.indexOf(flow.step);
  const memberNames = people.assignees.length ? people.assignees.map((a) => a.name).join(', ') : (people.assignee?.name ?? null);
  const by: Record<Step, string | null> = {
    RECEIVED: order.project.salesPerson?.fullName ?? people.sales?.name ?? null,
    TEAM: people.manager?.name ?? null,
    MEMBER: people.leader?.name ?? null,
    // ADR 0155: every member's name, earliest first.
    CHECKLIST: memberNames,
    WORK: memberNames,
    QC: people.leader?.name ?? null,
    SEND: people.sales?.name ?? null,
    DELIVERED: null,
  };
  const delivered = flow.step === 'DELIVERED' && flow.status !== 'cancelled';
  // With an issue open the order is with its member, but the person whose step it is still sees that step as theirs.
  // ADR 0155: a step that is with the member is with every member of the order.
  const ownTurn = !flow.withIds.includes(actor.id) && flow.ownIds.includes(actor.id);

  return {
    ...row,
    ...(ownTurn ? flow.own : {}),
    bdt,
    // ADR 0104: a BDT order has no sheet row to read the amount from, and Sales needs it beside the client.
    ...(bdt ? { valueCents: order.valueCents?.toString() ?? null } : {}),
    salesPerson: order.project.salesPerson?.fullName ?? null,
    rail: steps.map((step, i) => ({ step, label: STEP_LABEL[step], by: by[step], state: delivered || i < now_ ? ('done' as const) : i === now_ ? ('now' as const) : ('todo' as const) })),
    yourTurn: writer && (ownTurn || flow.withIds.includes(actor.id)),
    openIssues: row.openIssue ? order.project.issues.map((i) => ({ issueId: i.id, title: i.summary })) : [],
    startedAt: (order.checklistConfirmedAt ?? (order.opsStage !== 'TODO' ? order.assignedAt : null))?.toISOString() ?? null,
    siblings: siblings.map((s, i) => ({
      orderId: s.id,
      orderNumber: hidesBdtOrderId(ctx.scope, { teamId }) ? null : s.orderNumber,
      label: `Order ${i + 1} of ${siblings.length}`,
      status: s.status,
    })),
    details: {
      service: row.service,
      sheetStatus: KAM_STATUS_LABEL[order.kamStatus],
      instructionUrl: order.instructionUrl ?? order.project.instructionUrl ?? null,
      orderLink: order.project.orderLink ?? null,
      lastSyncedAt: (order.lastSyncedAt ?? order.project.lastSyncedAt)?.toISOString() ?? null,
    },
    can: {
      assignTeam: assignsTeam,
      // ADR 0136: member and helpers stay editable after delivery; only a cancelled order is closed.
      assignMember: !bdt && order.kamStatus !== 'CANCELLED' && leads,
      // A Manager or the Super Admin would only tell themselves.
      escalateToManager: !bdt && open && leads && actor.systemRole !== 'SUPER_ADMIN' && !isManagerAbove(actor, tree, teamId),
      confirmChecklist: !bdt && tasks && !confirmed && !closed && !!order.assigneeId,
      editTasks: !bdt && tasks && confirmed && !closed,
      checkQc: leads && flow.step === 'QC',
      addFiles: !bdt && may && !closed,
      editBdt: bdt && writer && (ctx.scope.bdtMember || ctx.scope.all),
    },
  };
};

/** GET /flow/projects/:projectId?orderId= */
export const orderPageHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = callerOf(req);
  const projectId = uuid.safeParse(req.params.projectId);
  if (!projectId.success) throw new AppError(404, 'Project not found');
  const orderId = typeof req.query.orderId === 'string' ? uuid.safeParse(req.query.orderId) : null;
  if (orderId && !orderId.success) throw new AppError(404, ORDER_NOT_FOUND);
  sendResponse(res, { statusCode: 200, success: true, message: 'Order', data: await orderPage(actor, tree, projectId.data, orderId?.data) });
});
