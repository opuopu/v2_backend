import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import { isWriter } from '../../authz/rules';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { dhakaToday } from '../Work/work.assign';
import { announceWorkChange } from '../Work/work.notify';
import { isClosedStage, setOpsStage, type StageChanged } from '../Work/work.stage';
import { flowOrderSelect, idParam, loadFlowOrder, logFlowEvent, mayWorkOnOrder, nameOf, NOT_YOUR_ORDER, ORDER_CLOSED, ORDER_NOT_FOUND, orderLabel, type FlowOrder } from './flow.files';
import { activeProjectTypes, MAX_TASKS, pickProjectType } from './flow.projectTypes';

// ADR 0102 §3: the checklist every order has. One format: Part, Task, Update date.
//
//   Before confirm   no rows are stored and nothing is suggested: the member writes the tasks (ADR 0108).
//   Confirm          the assignee, or whoever may assign in the team, once. The rows are stored, and an order in
//                    To do starts (In progress), the same change Start work makes. An order already past To do
//                    keeps its stage.
//   After confirm    the same people add, remove, finish and reopen tasks, until the order is closed.
//   Read             anyone who may open the project.

type Tx = Prisma.TransactionClient;

export const ALREADY_CONFIRMED = 'This checklist is already confirmed.';
export const EMPTY_LIST = 'Add at least one task.';
export const TOO_MANY = `A checklist can have ${MAX_TASKS} tasks at most.`;
export const NO_ASSIGNEE = 'Give this order to a member first.';
export const CONFIRM_FIRST = 'Confirm the checklist first.';
export const TASK_NOT_FOUND = 'Task not found';
export const dateAfterDue = (due: string) => `A task date cannot be after the order's due date (${due}).`;

export type TaskDraft = { part: string; task: string; dueDate: string | null };
export type ChecklistTask = TaskDraft & { id: string; doneAt: Date | null; doneBy: string | null };
export type Checklist = { confirmedAt: Date | null; confirmedBy: string | null; projectType: { id: string; name: string } | null; tasks: ChecklistTask[]; canConfirm: boolean; canEdit: boolean };

// ───────────────────────── Dates (pure) ─────────────────────────

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
/** The order's due date as a day in Asia/Dhaka (UTC+6), or null. */
export const dueDayOf = (deadlineAt: Date | null): string | null => (deadlineAt ? isoDay(new Date(deadlineAt.getTime() + 6 * 3600_000)) : null);

// ───────────────────────── Reading ─────────────────────────

const taskSelect = { id: true, part: true, task: true, dueDate: true, doneAt: true, doneById: true } as const;

const view = async (order: FlowOrder, may: boolean): Promise<Checklist> => {
  const type = pickProjectType(await activeProjectTypes(), order);
  const closed = isClosedStage(order.opsStage);
  const confirmed = !!order.checklistConfirmedAt;
  const rows = confirmed ? await prisma.orderTask.findMany({ where: { orderId: order.id }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], select: taskSelect }) : [];
  const ids = [...new Set([order.checklistConfirmedById, ...rows.map((r) => r.doneById)].filter((x): x is string => !!x))];
  const names = new Map((ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } }) : []).map((u) => [u.id, u.fullName]));
  return {
    confirmedAt: order.checklistConfirmedAt,
    confirmedBy: order.checklistConfirmedById ? (names.get(order.checklistConfirmedById) ?? 'Someone') : null,
    projectType: type ? { id: type.id, name: type.name } : null,
    tasks: rows.map((r) => ({ id: r.id, part: r.part, task: r.task, dueDate: r.dueDate ? isoDay(r.dueDate) : null, doneAt: r.doneAt, doneBy: r.doneById ? (names.get(r.doneById) ?? 'Someone') : null })),
    canConfirm: may && !confirmed && !closed && !!order.assigneeId,
    canEdit: may && confirmed && !closed,
  };
};

const fresh = async (orderId: string, may: boolean): Promise<Checklist> => {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: flowOrderSelect });
  if (!order) throw new AppError(404, ORDER_NOT_FOUND);
  return view(order, may);
};

export const getChecklist = async (actor: Actor, tree: OrgTree, orderId: string, now: Date = new Date()): Promise<Checklist> => {
  const { order } = await loadFlowOrder(actor, tree, orderId);
  return view(order, await mayManageTasks(actor, tree, order, now));
};

// ───────────────────────── Changes ─────────────────────────

const words = (max: number) => z.string().transform((s) => stripTags(s).replace(/\s+/g, ' ').trim()).pipe(z.string().min(1, 'Write the task').max(max));
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00.000Z`)) && new Date(`${s}T00:00:00.000Z`).toISOString().slice(0, 10) === s, 'Pick a date');
// ADR 0135: the task itself has no practical limit (10,000 characters is only a guard) and keeps its line breaks.
export const MAX_TASK_TEXT = 10_000;
const taskText = z
  .string()
  .transform((s) =>
    stripTags(s)
      .replace(/\r\n?/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
  .pipe(z.string().min(1, 'Write the task').max(MAX_TASK_TEXT, 'The task is too long.'));
export const taskDraftSchema = z.object({ part: words(80), task: taskText, dueDate: day.nullable().optional().transform((d) => d ?? null) }).strict();
// The list is capped by hand below, so the answer is a plain 422 line.
export const confirmSchema = z.object({ tasks: z.array(taskDraftSchema).max(500) }).strict();
export const doneSchema = z.object({ done: z.boolean() }).strict();

/** No task after the due date, while that date is still ahead. On an overdue order it would only allow dates already past. */
const checkDates = (tasks: TaskDraft[], order: Pick<FlowOrder, 'deadlineAt'>, now: Date) => {
  const due = dueDayOf(order.deadlineAt);
  if (due && due >= isoDay(dhakaToday(now)) && tasks.some((t) => t.dueDate && t.dueDate > due)) throw new AppError(422, dateAfterDue(due));
};
const toDate = (d: string | null) => (d ? new Date(`${d}T00:00:00.000Z`) : null);

/** ADR 0134: the task list is managed by whoever may work on the order, and also by the project's helpers. */
export const mayManageTasks = async (actor: Actor, tree: OrgTree, order: Pick<FlowOrder, 'projectId' | 'assigneeId' | 'deliveredByTeamId' | 'deliveredBy' | 'project'>, now: Date): Promise<boolean> => {
  if (await mayWorkOnOrder(actor, tree, order, now)) return true;
  if (!isWriter(actor)) return false;
  return !!(await prisma.projectHelper.findUnique({ where: { projectId_userId: { projectId: order.projectId, userId: actor.id } }, select: { id: true } }));
};

/** Loads the order for a task list change: 403 for someone who may not manage it, 409 once it is closed. */
const orderForTaskChange = async (actor: Actor, tree: OrgTree, orderId: string, now: Date) => {
  const found = await loadFlowOrder(actor, tree, orderId);
  if (!(await mayManageTasks(actor, tree, found.order, now))) throw new AppError(403, NOT_YOUR_ORDER);
  if (isClosedStage(found.order.opsStage)) throw new AppError(409, ORDER_CLOSED);
  return found;
};

/** Locks the order row and reads it again, so two changes at once run one after the other. */
const lockOrder = async (tx: Tx, actor: Actor, tree: OrgTree, orderId: string, now: Date): Promise<FlowOrder> => {
  await tx.$executeRaw`SELECT 1 FROM "orders" WHERE "id" = ${orderId}::uuid FOR UPDATE`;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: flowOrderSelect });
  if (!o) throw new AppError(404, ORDER_NOT_FOUND);
  if (!(await mayManageTasks(actor, tree, o, now))) throw new AppError(403, NOT_YOUR_ORDER);
  if (isClosedStage(o.opsStage)) throw new AppError(409, ORDER_CLOSED);
  return o;
};

export const confirmChecklist = async (actor: Actor, tree: OrgTree, orderId: string, tasks: TaskDraft[], now: Date = new Date()): Promise<Checklist> => {
  const { order, project } = await orderForTaskChange(actor, tree, orderId, now);
  if (order.checklistConfirmedAt) throw new AppError(409, ALREADY_CONFIRMED);
  if (tasks.length === 0) throw new AppError(422, EMPTY_LIST);
  if (tasks.length > MAX_TASKS) throw new AppError(422, TOO_MANY);
  let started: StageChanged | null = null;
  await prisma.$transaction(async (tx) => {
    const o = await lockOrder(tx, actor, tree, orderId, now);
    if (o.checklistConfirmedAt) throw new AppError(409, ALREADY_CONFIRMED);
    if (!o.assigneeId) throw new AppError(409, NO_ASSIGNEE);
    checkDates(tasks, o, now);
    await tx.orderTask.createMany({ data: tasks.map((t, i) => ({ orderId, part: t.part, task: t.task, dueDate: toDate(t.dueDate), position: i })) });
    await tx.order.update({ where: { id: orderId }, data: { checklistConfirmedAt: now, checklistConfirmedById: actor.id } });
    const byName = await nameOf(tx, actor.id);
    await logFlowEvent(tx, o, 'CHECKLIST_CONFIRMED', actor.id, { count: tasks.length, byName, line: `${byName} confirmed the checklist` }, now);
    // Confirming starts the work: the Start work change, To do to In progress. An order past To do keeps its stage.
    started = await setOpsStage(tx, { orderId, to: 'IN_PROGRESS', actorId: actor.id, byName, at: now, onlyFrom: ['TODO'] });
    await writeAudit(tx, {
      entity: 'ORDER',
      entityId: orderId,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { checklistConfirmedAt: [null, now.toISOString()], ...(started ? { opsStage: ['TODO', 'IN_PROGRESS'] } : {}) },
      meta: { projectId: o.projectId, orderNumber: orderLabel(o), via: 'CHECKLIST_CONFIRMED', tasks: tasks.length },
    });
  });
  await (started as StageChanged | null)?.publish();
  await announceWorkChange(tree, project, actor.id);
  return fresh(orderId, true);
};

/** The shared frame of a change to a confirmed checklist. */
const change = async (actor: Actor, tree: OrgTree, orderId: string, now: Date, run: (tx: Tx, o: FlowOrder) => Promise<void>): Promise<Checklist> => {
  const { project } = await orderForTaskChange(actor, tree, orderId, now);
  await prisma.$transaction(async (tx) => {
    const o = await lockOrder(tx, actor, tree, orderId, now);
    if (!o.checklistConfirmedAt) throw new AppError(409, CONFIRM_FIRST);
    await run(tx, o);
  });
  await announceWorkChange(tree, project, actor.id);
  return fresh(orderId, true);
};

const auditTask = (tx: Tx, o: FlowOrder, actorId: string, via: 'TASK_ADDED' | 'TASK_REMOVED', task: string) =>
  writeAudit(tx, { entity: 'ORDER', entityId: o.id, action: 'UPDATE', actorId, changes: { task: via === 'TASK_ADDED' ? [null, task] : [task, null] }, meta: { projectId: o.projectId, orderNumber: orderLabel(o), via } });

export const addTask = (actor: Actor, tree: OrgTree, orderId: string, draft: TaskDraft, now: Date = new Date()): Promise<Checklist> =>
  change(actor, tree, orderId, now, async (tx, o) => {
    checkDates([draft], o, now);
    const have = await tx.orderTask.aggregate({ where: { orderId }, _count: true, _max: { position: true } });
    if (have._count >= MAX_TASKS) throw new AppError(422, TOO_MANY);
    await tx.orderTask.create({ data: { orderId, part: draft.part, task: draft.task, dueDate: toDate(draft.dueDate), position: (have._max.position ?? -1) + 1 } });
    await auditTask(tx, o, actor.id, 'TASK_ADDED', draft.task);
  });

export const removeTask = (actor: Actor, tree: OrgTree, orderId: string, taskId: string, now: Date = new Date()): Promise<Checklist> =>
  change(actor, tree, orderId, now, async (tx, o) => {
    const row = await tx.orderTask.findFirst({ where: { id: taskId, orderId }, select: { id: true, task: true } });
    if (!row) throw new AppError(404, TASK_NOT_FOUND);
    await tx.orderTask.delete({ where: { id: row.id } });
    await auditTask(tx, o, actor.id, 'TASK_REMOVED', row.task);
  });

/** Finishes a task or reopens it. Asking for the state it already has changes nothing and writes no line. */
export const setTaskDone = (actor: Actor, tree: OrgTree, orderId: string, taskId: string, done: boolean, now: Date = new Date()): Promise<Checklist> =>
  change(actor, tree, orderId, now, async (tx, o) => {
    const row = await tx.orderTask.findFirst({ where: { id: taskId, orderId }, select: { id: true, task: true, doneAt: true } });
    if (!row) throw new AppError(404, TASK_NOT_FOUND);
    if (!!row.doneAt === done) return;
    await tx.orderTask.update({ where: { id: row.id }, data: done ? { doneAt: now, doneById: actor.id } : { doneAt: null, doneById: null } });
    const byName = await nameOf(tx, actor.id);
    await logFlowEvent(tx, o, done ? 'TASK_DONE' : 'TASK_UNDONE', actor.id, { taskId: row.id, task: row.task, byName, line: done ? `${byName} finished "${row.task}"` : `${byName} reopened "${row.task}"` }, now);
  });

// ───────────────────────── Route handlers ─────────────────────────

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};
const orderIdOf = (req: Request) => idParam(req.params.orderId, ORDER_NOT_FOUND);

/** GET /flow/orders/:orderId/checklist */
export const getChecklistHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Checklist', data: await getChecklist(actor, tree, orderIdOf(req)) });
});

/** POST /flow/orders/:orderId/checklist/confirm { tasks } */
export const confirmChecklistHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await confirmChecklist(actor, tree, orderIdOf(req), confirmSchema.parse(req.body ?? {}).tasks);
  sendResponse(res, { statusCode: 200, success: true, message: 'Checklist confirmed', data });
});

/** POST /flow/orders/:orderId/checklist/tasks { part, task, dueDate } */
export const addTaskHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await addTask(actor, tree, orderIdOf(req), taskDraftSchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 200, success: true, message: 'Task added', data });
});

/** DELETE /flow/orders/:orderId/checklist/tasks/:taskId */
export const removeTaskHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await removeTask(actor, tree, orderIdOf(req), idParam(req.params.taskId, TASK_NOT_FOUND));
  sendResponse(res, { statusCode: 200, success: true, message: 'Task removed', data });
});

/** POST /flow/orders/:orderId/checklist/tasks/:taskId/done { done } */
export const setTaskDoneHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await setTaskDone(actor, tree, orderIdOf(req), idParam(req.params.taskId, TASK_NOT_FOUND), doneSchema.parse(req.body ?? {}).done);
  sendResponse(res, { statusCode: 200, success: true, message: 'Checklist saved', data });
});
