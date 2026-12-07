import type { Request } from 'express';
import { z } from 'zod';
import type { OpsStage, Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { queueFanout, REALTIME_EVENT } from '../Notification/notification.fanout';
import { opsLeadsOf } from '../Ticket/ticket.owner';
import { isWriter } from '../../authz/rules';
import { isAwayBackupToday } from '../OpsTeam/opsTeam.service';
import { canAssignInTeam, canLeadTeam } from './work.assign';

// T-295 / ADR 0060 §6.5: the Ops stage of an order. setOpsStage is the one writer of opsStage and
// stageBeforeWaiting (the KAM copy writes Delivered/Cancelled itself and reports it through recordKamStage).
// Every change writes a STAGE_CHANGED log line and, after commit, stage.changed with ids only.
//
//   Order created            → To do (column default)
//   First Daily log          → In progress            (dailyLogPosted)
//   Request info open        → Waiting on Sales       (requestInfoOpened; stores the stage before)
//   Last Request info closed → the stored stage       (requestInfoClosed)
//   Submit for QC / QC pass  → QC / Delivery requested (T-296 calls setOpsStage)
//   KAM Delivered/Cancelled  → Done, off the board    (work.orderSync.ts → recordKamStage)
//   The Lead moves a card    → any column but Delivery requested (moveStage)

type Tx = Prisma.TransactionClient;
type AfterCommit = () => Promise<void>;

export const STAGE_LABEL: Record<OpsStage, string> = {
  TODO: 'To do',
  IN_PROGRESS: 'In progress',
  WAITING_ON_SALES: 'Waiting on Sales',
  QC: 'QC',
  DELIVERY_REQUESTED: 'Delivery requested',
  DONE: 'Done',
};
export const BOARD_STAGES = ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERY_REQUESTED'] as const;

export const ORDER_NOT_FOUND = 'Order not found';
export const MOVE_NOT_ALLOWED = "Only the Ops Lead of this order's team can move it.";
export const BOARD_NOT_ALLOWED = 'Only an Ops Lead can see the board.';
export const USE_QC_PASS = 'Use QC pass to request delivery.';
export const DONE_FROM_KAM = 'Delivered comes only from the KAM sheet.';
export const ORDER_CLOSED = 'This order is closed.';
export const CHANGED_MEANWHILE = 'This card was moved meanwhile. Reload and try again.';
export const alreadyIn = (stage: OpsStage) => `Already in ${STAGE_LABEL[stage]}.`;

const stageSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  stageBeforeWaiting: true,
  assigneeId: true,
  lastLogAt: true,
  deliveredByTeamId: true,
  project: { select: { teamId: true } },
} as const;
type StageRow = Prisma.OrderGetPayload<{ select: typeof stageSelect }>;

/** The order's Ops team: Delivered By's team, else the project's (as ticket.owner's opsTeamOf). */
const teamOf = (o: { deliveredByTeamId: string | null; project: { teamId: string | null } }) => o.deliveredByTeamId ?? o.project.teamId ?? null;

const label = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;

/** v4 UI wording 3.3. */
export const stageLine = (from: OpsStage, to: OpsStage, byName: string | null) =>
  `Stage: ${STAGE_LABEL[from]} → ${STAGE_LABEL[to]}${byName ? ` by ${byName}` : ''}`;

/** The log line and the ids-only event, shared by every change. */
const logAndAnnounce = async (tx: Tx, o: StageRow, from: OpsStage, to: OpsStage, actorId: string | null, byName: string | null, at: Date, line?: string): Promise<Announce> => {
  const auto = !actorId;
  const row = await tx.workEvent.create({
    data: {
      projectId: o.projectId,
      orderId: o.id,
      type: 'STAGE_CHANGED',
      actorId,
      meta: { side: 'OPERATION', orderId: o.id, orderNumber: label(o), from, to, ...(auto ? { auto: true } : { byName }), line: line ?? stageLine(from, to, byName) } as Prisma.InputJsonValue,
      createdAt: at,
    },
    select: { id: true },
  });
  const teamId = teamOf(o);
  const lead = teamId ? ((await opsLeadsOf(tx, [teamId])).get(teamId)?.id ?? null) : null;
  const userIds = [o.assigneeId, lead, actorId].filter((x): x is string => !!x);
  const publish = async () => {
    try {
      await queueFanout({ userIds, event: { type: REALTIME_EVENT.STAGE_CHANGED, orderId: o.id, projectId: o.projectId } });
    } catch (err) {
      console.error('Queueing stage.changed failed', o.id, (err as Error).message);
    }
  };
  return { eventId: row.id, publish };
};

/** What a change sends after commit, and the id of its log line. */
export type Announce = { eventId: bigint; publish: AfterCommit };

/**
 * Gathers what a transaction's changes send, so the caller runs it once `$transaction` has resolved. A rolled-back
 * transaction never reaches `send`, so it sends nothing. The same pattern as every other after-commit list here.
 */
export const afterCommit = () => {
  const list: AfterCommit[] = [];
  return {
    add: <T extends { publish: AfterCommit } | null>(a: T): T => {
      if (a) list.push(a.publish);
      return a;
    },
    send: async () => {
      for (const p of list) await p();
    },
  };
};

export type StageChange = {
  orderId: string;
  to: OpsStage;
  /** The person who moved it; null for a system change (logged with auto). */
  actorId: string | null;
  byName?: string | null;
  at?: Date;
  /** Change only from one of these stages (T-296: Submit for QC from In progress, and so on). */
  onlyFrom?: readonly OpsStage[];
  /** T-296: the log line in place of "Stage: a → b by name" (v4 UI wording 3.3, "Submitted for QC by <name>"). */
  line?: string;
};
export type StageChanged = Announce & { orderId: string; projectId: string; from: OpsStage; to: OpsStage };

/**
 * The one writer of an order's Ops stage. Runs inside the caller's transaction; returns null when nothing changed
 * (same stage, the order is Done, not in onlyFrom, or moved meanwhile). Run `publish` after the commit.
 */
export const setOpsStage = async (tx: Tx, c: StageChange): Promise<StageChanged | null> => {
  const at = c.at ?? new Date();
  const o = await tx.order.findUnique({ where: { id: c.orderId }, select: stageSelect });
  if (!o) return null;
  const from = o.opsStage;
  if (from === c.to || from === 'DONE' || c.to === 'DONE') return null;
  if (c.onlyFrom && !c.onlyFrom.includes(from)) return null;
  const data: Prisma.OrderUncheckedUpdateManyInput = { opsStage: c.to };
  if (c.to === 'WAITING_ON_SALES') data.stageBeforeWaiting = from;
  else if (from === 'WAITING_ON_SALES') data.stageBeforeWaiting = null;
  // Guarded on the stage read above, so two changes at once cannot both win.
  const { count } = await tx.order.updateMany({ where: { id: o.id, opsStage: from }, data });
  if (count !== 1) return null;
  const a = await logAndAnnounce(tx, o, from, c.to, c.actorId, c.actorId ? (c.byName ?? null) : null, at, c.line);
  return { ...a, orderId: o.id, projectId: o.projectId, from, to: c.to };
};

// ───────────────────────── Automatic changes ─────────────────────────

/** A Daily log on an order in To do moves it to In progress (one waiting on Sales goes back to In progress later). */
export const dailyLogPosted = async (tx: Tx, orderId: string | null, at: Date = new Date()): Promise<Announce | null> => {
  if (!orderId) return null;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { opsStage: true, stageBeforeWaiting: true } });
  if (!o) return null;
  if (o.opsStage === 'WAITING_ON_SALES' && o.stageBeforeWaiting === 'TODO') {
    await tx.order.updateMany({ where: { id: orderId, opsStage: 'WAITING_ON_SALES', stageBeforeWaiting: 'TODO' }, data: { stageBeforeWaiting: 'IN_PROGRESS' } });
    return null;
  }
  return setOpsStage(tx, { orderId, to: 'IN_PROGRESS', actorId: null, at, onlyFrom: ['TODO'] });
};

/** An open Request info moves the order to Waiting on Sales and keeps the stage before (a second one keeps it). */
export const requestInfoOpened = async (tx: Tx, orderId: string | null, at: Date = new Date()): Promise<Announce | null> => {
  if (!orderId) return null;
  return setOpsStage(tx, { orderId, to: 'WAITING_ON_SALES', actorId: null, at });
};

/** When the last open Request info on the order closes, the order goes back to the stored stage. */
export const requestInfoClosed = async (tx: Tx, orderId: string | null, at: Date = new Date()): Promise<Announce | null> => {
  if (!orderId) return null;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { opsStage: true, stageBeforeWaiting: true, lastLogAt: true } });
  if (!o || o.opsStage !== 'WAITING_ON_SALES') return null;
  const stillOpen = await tx.ticket.count({ where: { orderId, type: 'REQUEST_INFO', status: 'OPEN' } });
  if (stillOpen > 0) return null;
  const back = o.stageBeforeWaiting ?? (o.lastLogAt ? 'IN_PROGRESS' : 'TODO');
  return setOpsStage(tx, { orderId, to: back, actorId: null, at, onlyFrom: ['WAITING_ON_SALES'] });
};

/**
 * The KAM copy changed an order's status and with it opsStage (Delivered/Cancelled → Done, reopened → To do).
 * Called right after that update, inside the same transaction: logs the change and clears the stored stage.
 */
export const recordKamStage = async (tx: Tx, orderId: string, from: string, to: unknown, at: Date): Promise<Announce | null> => {
  if (typeof to !== 'string' || to === from) return null;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: stageSelect });
  if (!o || o.opsStage !== to) return null;
  if (o.stageBeforeWaiting) await tx.order.update({ where: { id: orderId }, data: { stageBeforeWaiting: null } });
  return logAndAnnounce(tx, o, from as OpsStage, to as OpsStage, null, null, at);
};

// ───────────────────────── The Lead moves a card ─────────────────────────

export const moveBodySchema = z.object({ stage: z.enum(['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERY_REQUESTED', 'DONE']) }).strict();

/** The Lead of the team, a Head or Manager above it, Super Admin, or the Lead's backup standing in today (T-297). */
export const canMoveInTeam = (actor: Actor, tree: OrgTree, teamId: string | null, now: Date = new Date()): Promise<boolean> => canLeadTeam(actor, tree, teamId, now);

export const moveStage = async (actor: Actor, tree: OrgTree, orderId: string, to: OpsStage, now: Date = new Date()) => {
  const check = async (o: StageRow) => {
    if (!(await canMoveInTeam(actor, tree, teamOf(o), now))) throw new AppError(403, MOVE_NOT_ALLOWED);
  };
  const before = await prisma.order.findUnique({ where: { id: orderId }, select: stageSelect });
  if (!before) throw new AppError(404, ORDER_NOT_FOUND);
  await check(before);
  if (to === 'DELIVERY_REQUESTED') throw new AppError(422, USE_QC_PASS);
  if (to === 'DONE') throw new AppError(422, DONE_FROM_KAM);

  const out = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: stageSelect });
    await check(o);
    if (o.opsStage === 'DONE') throw new AppError(409, ORDER_CLOSED);
    if (o.opsStage === to) throw new AppError(409, alreadyIn(to));
    const byName = (await tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
    const changed = await setOpsStage(tx, { orderId, to, actorId: actor.id, byName, at: now, onlyFrom: [o.opsStage] });
    if (!changed) throw new AppError(409, CHANGED_MEANWHILE);
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'STAGE_CHANGE',
      actorId: actor.id,
      changes: { opsStage: [changed.from, to] },
      meta: { projectId: o.projectId, orderNumber: label(o) },
    });
    return changed;
  });
  await out.publish();
  return { orderId, from: out.from, to: out.to, message: `Moved to ${STAGE_LABEL[to]}.` };
};

// ───────────────────────── Board ─────────────────────────

const MINUTE = 60_000;

/** The Operation teams whose board the caller may read: Super Admin all; otherwise those they lead, manage or stand in for. */
export const boardTeamsOf = async (actor: Actor, tree: OrgTree, now: Date = new Date()): Promise<string[]> => {
  const ops = [...tree.values()].filter((u) => u.type === 'TEAM' && u.isActive && departmentKindOf(tree, u.id) === 'OPERATION').map((u) => u.id);
  const led = ops.filter((id) => canAssignInTeam(actor, tree, id));
  if (!isWriter(actor) || actor.systemRole === 'SUPER_ADMIN') return led;
  const mine = ops.filter((id) => !led.includes(id) && actor.memberships.some((m) => m.unitId === id));
  const standIn = await Promise.all(mine.map((id) => isAwayBackupToday(actor.id, id, now)));
  return [...led, ...mine.filter((_, i) => standIn[i])];
};

export const board = async (actor: Actor, tree: OrgTree, teamId?: string, now: Date = new Date()) => {
  let teams = await boardTeamsOf(actor, tree, now);
  if (teamId) teams = teams.filter((t) => t === teamId);
  if (teams.length === 0) throw new AppError(403, BOARD_NOT_ALLOWED);
  const rows = await prisma.order.findMany({
    where: {
      opsStage: { in: [...BOARD_STAGES] },
      OR: [{ deliveredByTeamId: { in: teams } }, { deliveredByTeamId: null, project: { teamId: { in: teams } } }],
    },
    orderBy: [{ deadlineAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
    select: {
      id: true,
      projectId: true,
      orderNumber: true,
      orderKey: true,
      opsStage: true,
      progress: true,
      lastLogAt: true,
      priority: true,
      deadlineAt: true,
      internalDeadlineAt: true,
      deliveredByTeamId: true,
      assignee: { select: { id: true, fullName: true } },
      project: { select: { teamId: true, clientUserId: true, name: true } },
    },
  });
  const cards = rows.map((r) => ({
    orderId: r.id,
    projectId: r.projectId,
    orderNumber: label(r),
    client: r.project.clientUserId,
    projectName: r.project.name,
    teamId: r.deliveredByTeamId ?? r.project.teamId,
    stage: r.opsStage,
    assignee: r.assignee ? { id: r.assignee.id, name: r.assignee.fullName } : null,
    progress: r.progress,
    lastLogAt: r.lastLogAt,
    minutesSinceLastLog: r.lastLogAt ? Math.max(0, Math.round((now.getTime() - r.lastLogAt.getTime()) / MINUTE)) : null,
    priority: r.priority,
    deadlineAt: r.deadlineAt,
    internalDeadlineAt: r.internalDeadlineAt,
  }));
  return {
    teams,
    columns: BOARD_STAGES.map((stage) => ({ stage, label: STAGE_LABEL[stage], cards: cards.filter((c) => c.stage === stage) })),
  };
};

// ───────────────────────── Route handlers ─────────────────────────

const idSchema = z.string().uuid();
const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** GET /work/board?teamId= */
export const boardHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const team = typeof req.query.teamId === 'string' ? idSchema.safeParse(req.query.teamId) : null;
  if (team && !team.success) throw new AppError(403, BOARD_NOT_ALLOWED);
  const data = await board(actor, tree, team?.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Board', data });
});

/** POST /work/orders/:id/stage { stage } */
export const moveStageHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, ORDER_NOT_FOUND);
  const body = moveBodySchema.parse(req.body);
  const data = await moveStage(actor, tree, id.data, body.stage);
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});
