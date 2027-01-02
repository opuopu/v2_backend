import type { Request } from 'express';
import { z } from 'zod';
import { orderTeamId, USES_PROJECT_TEAM } from './work.orderTeam';
import type { OpsStage, Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { currentTabOrderWhere } from '../Project/project.service';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { queueFanout, REALTIME_EVENT } from '../Notification/notification.fanout';
import { assigneeTeamOf, memberIdsOf, opsLeadsOf } from '../Ticket/ticket.owner';
import { assigneesSelect, toRefs } from './work.assignees';
import { isWriter } from '../../authz/rules';
import { isAwayBackupToday } from '../OpsTeam/opsTeam.service';
import { canAssignInTeam, canLeadTeam } from './work.assign';
import { filterQuerySchema } from './work.validation';

// T-295 / ADR 0060 §6.5: the Ops stage of an order. setOpsStage is the one writer of opsStage and
// stageBeforeWaiting (the KAM copy writes Delivered/Cancelled itself and reports it through recordKamStage).
// Every change writes a STAGE_CHANGED log line and, after commit, stage.changed with ids only.
//
//   Order created            → To do (column default)
//   First Daily log          → In progress            (dailyLogPosted)
//   Daily log after QC failed or Revision → In progress (dailyLogPosted, T-325)
//   Request info open        → Waiting on Sales       (requestInfoOpened; stores the stage before)
//   Last Request info closed → the stored stage       (requestInfoClosed)
//   Submit for QC / QC pass  → QC / Delivery requested (T-296 calls setOpsStage)
//   QC send-back             → QC failed              (work.qc.ts, T-325)
//   Delivery proof           → Delivered              (deliveryRecorded, T-325)
//   KAM Delivered            → Delivered; KAM Revision → Revision; KAM Cancelled → Done (kamStageChanged, T-325)
//   The Lead moves a card    → any board column but Delivery requested (moveStage)
//
// T-325 / ADR 0068: every change is checked against one transition table (STAGE_NEXT). Resolving an Issue or closing a
// ticket never changes the stage, except the Request info rule above.

type Tx = Prisma.TransactionClient;
type AfterCommit = () => Promise<void>;

export const STAGE_LABEL: Record<OpsStage, string> = {
  TODO: 'To do',
  IN_PROGRESS: 'In progress',
  WAITING_ON_SALES: 'Waiting on Sales',
  QC: 'QC',
  QC_FAILED: 'QC failed',
  DELIVERY_REQUESTED: 'Delivery requested',
  DELIVERED: 'Delivered',
  REVISION: 'Revision',
  DONE: 'Done',
};
export const BOARD_STAGES = ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'QC_FAILED', 'DELIVERY_REQUESTED', 'REVISION'] as const;
/** T-325: stages where the order's work is finished: never late, off My tasks, no system reminders. */
export const CLOSED_STAGES = ['DELIVERED', 'DONE'] as const satisfies readonly OpsStage[];
export const isClosedStage = (s: OpsStage) => (CLOSED_STAGES as readonly OpsStage[]).includes(s);

/**
 * T-325 / ADR 0068: the one transition table. A change not listed here is refused by setOpsStage. Done is reached and
 * left only through the KAM copy (`kam: true`).
 */
export const STAGE_NEXT: Record<OpsStage, readonly OpsStage[]> = {
  TODO: ['IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERED', 'REVISION', 'DONE'],
  IN_PROGRESS: ['TODO', 'WAITING_ON_SALES', 'QC', 'DELIVERED', 'REVISION', 'DONE'],
  WAITING_ON_SALES: ['TODO', 'IN_PROGRESS', 'QC', 'QC_FAILED', 'DELIVERY_REQUESTED', 'DELIVERED', 'REVISION', 'DONE'],
  QC: ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC_FAILED', 'DELIVERY_REQUESTED', 'DELIVERED', 'REVISION', 'DONE'],
  QC_FAILED: ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERED', 'REVISION', 'DONE'],
  DELIVERY_REQUESTED: ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERED', 'REVISION', 'DONE'],
  DELIVERED: ['REVISION', 'DONE', 'TODO'],
  REVISION: ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERED', 'DONE'],
  DONE: ['TODO', 'REVISION'],
};
export const canMoveStage = (from: OpsStage, to: OpsStage) => STAGE_NEXT[from].includes(to);

export const ORDER_NOT_FOUND = 'Order not found';
export const MOVE_NOT_ALLOWED = "Only the Ops Lead of this order's team can move it.";
export const BOARD_NOT_ALLOWED = 'Only an Ops Lead can see the board.';
export const USE_QC_PASS = 'Use QC pass to request delivery.';
export const DONE_FROM_KAM = 'Delivered comes only from the KAM sheet.';
export const DELIVERED_FROM_PROOF = 'Delivered comes only from delivery proof or the KAM sheet.';
export const ORDER_CLOSED = 'This order is closed.';
export const CHANGED_MEANWHILE = 'This card was moved meanwhile. Reload and try again.';
export const alreadyIn = (stage: OpsStage) => `Already in ${STAGE_LABEL[stage]}.`;
export const cannotMove = (from: OpsStage, to: OpsStage) => `An order in ${STAGE_LABEL[from]} cannot move to ${STAGE_LABEL[to]}.`;

const stageSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  stageBeforeWaiting: true,
  assigneeId: true,
  assignees: assigneesSelect,
  lastLogAt: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  project: { select: { teamId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const;
type StageRow = Prisma.OrderGetPayload<{ select: typeof stageSelect }>;

const teamOf = orderTeamId;
/** ADR 0142 follow-up: the assignee's team among the project's teams (main or extra); the order's team otherwise. */
const assigneeTeam = (db: Tx | typeof prisma, o: StageRow) =>
  assigneeTeamOf(db, { base: teamOf(o), mainTeamId: o.project.teamId, extraTeamIds: o.project.extraTeams.map((e) => e.teamId), assigneeId: o.assigneeId, assigneeIds: memberIdsOf(o) });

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
  // ADR 0142 follow-up: the Lead of the order's team and, when it is an extra team, of the assignee's team.
  const teamIds = [...new Set([teamOf(o), await assigneeTeam(tx, o)].filter((x): x is string => !!x))];
  const leads = teamIds.length ? [...(await opsLeadsOf(tx, teamIds)).values()].map((l) => l.id) : [];
  // ADR 0155: every member of the order hears it.
  const userIds = [...new Set([...memberIdsOf(o), ...leads, actorId].filter((x): x is string => !!x))];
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
  /** T-325: the KAM copy may move an order into or out of Done; nobody else may. */
  kam?: boolean;
  /** ADR 0104: a BDT Delivery has no QC step, so it goes straight to Delivery requested. */
  direct?: boolean;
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
  if (from === c.to) return null;
  if (!c.kam && (from === 'DONE' || c.to === 'DONE')) return null;
  if (!c.direct && !canMoveStage(from, c.to)) return null;
  if (c.onlyFrom && !c.onlyFrom.includes(from)) return null;
  const data: Prisma.OrderUncheckedUpdateManyInput = { opsStage: c.to };
  if (c.to === 'WAITING_ON_SALES') data.stageBeforeWaiting = from;
  else if (from === 'WAITING_ON_SALES' || c.kam) data.stageBeforeWaiting = null;
  // Guarded on the stage read above, so two changes at once cannot both win.
  const { count } = await tx.order.updateMany({ where: { id: o.id, opsStage: from }, data });
  if (count !== 1) return null;
  const a = await logAndAnnounce(tx, o, from, c.to, c.actorId, c.actorId ? (c.byName ?? null) : null, at, c.line);
  return { ...a, orderId: o.id, projectId: o.projectId, from, to: c.to };
};

/**
 * A card that left QC or Delivery requested ends what its QC waiting or Request delivery ticket waited for: the ticket
 * closes (by the Lead who moved it, or Portal Bot for the KAM copy). A message still held for QC is rejected as Send back does, so a later QC pass cannot
 * release it. Runs in the caller's transaction; returns the after-commit steps.
 */
export const stageLeft = async (tx: Tx, c: { orderId: string; from: OpsStage; actorId: string | null; at: Date }): Promise<AfterCommit[]> => {
  if (c.from !== 'QC' && c.from !== 'DELIVERY_REQUESTED') return [];
  // Imported here: ticket.service imports this file.
  const { closeOrderTickets } = await import('../Ticket/ticket.service');
  if (c.from === 'QC') {
    await tx.workItem.updateMany({ where: { orderId: c.orderId, qcState: 'PENDING', cancelledAt: null }, data: { qcState: 'FAILED', qcById: c.actorId, qcAt: c.at } });
    return closeOrderTickets(tx, c.orderId, ['QC_WAITING'], c.actorId, c.at);
  }
  return closeOrderTickets(tx, c.orderId, ['REQUEST_DELIVERY'], c.actorId, c.at);
};

// ───────────────────────── Automatic changes ─────────────────────────

/** T-325: the stages a Daily log moves on to In progress. */
export const LOG_MOVES_FROM: readonly OpsStage[] = ['TODO', 'QC_FAILED', 'REVISION'];

/**
 * A Daily log on an order in To do, QC failed or Revision moves it to In progress (one waiting on Sales goes back to
 * In progress later).
 */
export const dailyLogPosted = async (tx: Tx, orderId: string | null, at: Date = new Date()): Promise<Announce | null> => {
  if (!orderId) return null;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { opsStage: true, stageBeforeWaiting: true } });
  if (!o) return null;
  if (o.opsStage === 'WAITING_ON_SALES' && o.stageBeforeWaiting && LOG_MOVES_FROM.includes(o.stageBeforeWaiting)) {
    await tx.order.updateMany({ where: { id: orderId, opsStage: 'WAITING_ON_SALES', stageBeforeWaiting: o.stageBeforeWaiting }, data: { stageBeforeWaiting: 'IN_PROGRESS' } });
    return null;
  }
  return setOpsStage(tx, { orderId, to: 'IN_PROGRESS', actorId: null, at, onlyFrom: LOG_MOVES_FROM });
};

/**
 * ADR 0104: a BDT Delivery goes straight to Sales, so the order waits to be sent. On an order that was delivered already
 * (the client asked for a change) it opens the order again.
 */
export const bdtDeliveryPosted = async (tx: Tx, orderId: string, actorId: string, at: Date = new Date()): Promise<Announce | null> => {
  const byName = (await tx.user.findUnique({ where: { id: actorId }, select: { fullName: true } }))?.fullName ?? null;
  const moved = await setOpsStage(tx, { orderId, to: 'DELIVERY_REQUESTED', actorId, byName, at, direct: true, line: `Delivery sent to Sales by ${byName ?? 'BDT'}` });
  if (moved?.from === 'DELIVERED') {
    await tx.order.update({ where: { id: orderId }, data: { kamStatus: 'WIP' } });
    await tx.project.update({ where: { id: moved.projectId }, data: { status: 'WIP' } });
  }
  return moved;
};

/** T-325: delivery proof recorded on the order moves it to Delivered. */
export const deliveryRecorded = async (tx: Tx, orderId: string | null, actorId: string | null, at: Date = new Date()): Promise<Announce | null> => {
  if (!orderId) return null;
  return setOpsStage(tx, { orderId, to: 'DELIVERED', actorId, at });
};

/**
 * An open Request info moves the order to Waiting on Sales and keeps the stage before (a second one keeps it). An order
 * still waiting for its member or checklist stays there (ADR 0102 §26): the question alone waits on Sales.
 */
export const requestInfoOpened = async (tx: Tx, orderId: string | null, at: Date = new Date()): Promise<Announce | null> => {
  if (!orderId) return null;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { opsStage: true, checklistConfirmedAt: true, _count: { select: { assignees: true } } } });
  if (!o || (o.opsStage === 'TODO' && !(o._count.assignees && o.checklistConfirmedAt))) return null;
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
 * T-325: the KAM copy changed an order's status, and with it the stage (Delivered → Delivered, Revision → Revision,
 * Cancelled → Done, reopened → To do). Runs inside the sync transaction through setOpsStage, which logs the change and
 * clears the stored stage.
 */
export const kamStageChanged = async (tx: Tx, orderId: string, to: OpsStage | undefined, at: Date): Promise<StageChanged | null> => {
  if (!to) return null;
  return setOpsStage(tx, { orderId, to, actorId: null, at, kam: true });
};

// ───────────────────────── The Lead moves a card ─────────────────────────

export const moveBodySchema = z
  .object({ stage: z.enum(['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'QC_FAILED', 'DELIVERY_REQUESTED', 'DELIVERED', 'REVISION', 'DONE']) })
  .strict();

/** The Lead of the team, a Head or Manager above it, Super Admin, or the Lead's backup standing in today (T-297). */
export const canMoveInTeam = (actor: Actor, tree: OrgTree, teamId: string | null, now: Date = new Date()): Promise<boolean> => canLeadTeam(actor, tree, teamId, now);

export const moveStage = async (actor: Actor, tree: OrgTree, orderId: string, to: OpsStage, now: Date = new Date()) => {
  // ADR 0142 follow-up: the Lead of the assignee's team may move the card too when that is an extra team (as for QC).
  const check = async (o: StageRow) => {
    if (await canMoveInTeam(actor, tree, teamOf(o), now)) return;
    const own = await assigneeTeam(prisma, o);
    if (own === teamOf(o) || !(await canMoveInTeam(actor, tree, own, now))) throw new AppError(403, MOVE_NOT_ALLOWED);
  };
  const before = await prisma.order.findUnique({ where: { id: orderId }, select: stageSelect });
  if (!before) throw new AppError(404, ORDER_NOT_FOUND);
  await check(before);
  if (to === 'DELIVERY_REQUESTED') throw new AppError(422, USE_QC_PASS);
  if (to === 'DONE') throw new AppError(422, DONE_FROM_KAM);
  if (to === 'DELIVERED') throw new AppError(422, DELIVERED_FROM_PROOF);

  const out = await prisma.$transaction(async (tx) => {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: stageSelect });
    await check(o);
    if (o.opsStage === 'DONE') throw new AppError(409, ORDER_CLOSED);
    if (o.opsStage === to) throw new AppError(409, alreadyIn(to));
    if (!canMoveStage(o.opsStage, to)) throw new AppError(409, cannotMove(o.opsStage, to));
    const byName = (await tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
    const changed = await setOpsStage(tx, { orderId, to, actorId: actor.id, byName, at: now, onlyFrom: [o.opsStage] });
    if (!changed) throw new AppError(409, CHANGED_MEANWHILE);
    const closes = await stageLeft(tx, { orderId, from: changed.from, actorId: actor.id, at: now });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: o.id,
      action: 'STAGE_CHANGE',
      actorId: actor.id,
      changes: { opsStage: [changed.from, to] },
      meta: { projectId: o.projectId, orderNumber: label(o) },
    });
    return { ...changed, closes };
  });
  await out.publish();
  for (const p of out.closes) await p();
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

/**
 * ADR 0098: what narrows the desk lists. One team id (a Manager opened that team), or the Super Admin's Operation and
 * Sales teams. `teams` never grows past the caller's own desk, whatever is asked for.
 */
export type DeskFilter = string | { opsTeamIds?: string[]; salesTeamIds?: string[] };
export const deskTeamsOf = async (actor: Actor, tree: OrgTree, filter: DeskFilter | undefined, now: Date): Promise<{ teams: string[]; sales: Prisma.OrderWhereInput }> => {
  const all = await boardTeamsOf(actor, tree, now);
  if (typeof filter === 'string') return { teams: all.filter((t) => t === filter), sales: {} };
  return {
    teams: filter?.opsTeamIds?.length ? all.filter((t) => filter.opsTeamIds!.includes(t)) : all,
    sales: filter?.salesTeamIds?.length ? { project: { profile: { salesTeamId: { in: filter.salesTeamIds } } } } : {},
  };
};
/** Reads the desk filter of a request; a bad id is refused with the list's own sentence. */
export const deskFilterOf = (query: Request['query'], refused: string): DeskFilter | undefined => {
  if (typeof query.teamId === 'string') {
    const team = z.string().uuid().safeParse(query.teamId);
    if (!team.success) throw new AppError(403, refused);
    return team.data;
  }
  const sides = filterQuerySchema.pick({ opsTeamIds: true, salesTeamIds: true }).safeParse(query);
  if (!sides.success) throw new AppError(403, refused);
  return sides.data;
};

export const board = async (actor: Actor, tree: OrgTree, filter?: DeskFilter, now: Date = new Date()) => {
  const { teams, sales } = await deskTeamsOf(actor, tree, filter, now);
  if (teams.length === 0) throw new AppError(403, BOARD_NOT_ALLOWED);
  const rows = await prisma.order.findMany({
    where: {
      opsStage: { in: [...BOARD_STAGES] },
      // ADR 0147: only orders of the Current KAM tab (or made in the portal).
      AND: [sales, currentTabOrderWhere()],
      // ADR 0142 follow-up: also the orders of projects where one of the caller's teams is an extra team.
      OR: [{ deliveredByTeamId: { in: teams } }, { ...USES_PROJECT_TEAM, project: { teamId: { in: teams } } }, { project: { extraTeams: { some: { teamId: { in: teams } } } } }],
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
      deliveredBy: true,
      assignee: { select: { id: true, fullName: true } },
      assignees: assigneesSelect,
      project: { select: { teamId: true, clientUserId: true, name: true } },
    },
  });
  const cards = rows.map((r) => {
    const own = orderTeamId(r);
    return {
    orderId: r.id,
    projectId: r.projectId,
    orderNumber: label(r),
    client: r.project.clientUserId,
    projectName: r.project.name,
    teamId: own,
    /** ADR 0142 follow-up: on the caller's board only because one of their teams is an extra team of the project. */
    extraTeam: !(own && teams.includes(own)),
    stage: r.opsStage,
    assignee: r.assignee ? { id: r.assignee.id, name: r.assignee.fullName } : null,
    assignees: toRefs(r.assignees),
    progress: r.progress,
    lastLogAt: r.lastLogAt,
    minutesSinceLastLog: r.lastLogAt ? Math.max(0, Math.round((now.getTime() - r.lastLogAt.getTime()) / MINUTE)) : null,
    priority: r.priority,
    deadlineAt: r.deadlineAt,
    internalDeadlineAt: r.internalDeadlineAt,
    };
  });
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
  const data = await board(actor, tree, deskFilterOf(req.query, BOARD_NOT_ALLOWED));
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
