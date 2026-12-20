import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { FILE_PURPOSES, MAX_FILE_BYTES } from '../File/file.constant';
import { parseKey, registerDownloadCheck } from '../File/file.service';
import { opsTeamOf } from '../Ticket/ticket.owner';
import { projectWhere, workScope } from '../Work/work.access';
import { canLeadTeam } from '../Work/work.assign';
import { notHeldError } from '../Work/work.holding';
import { announceWorkChange } from '../Work/work.notify';
import { loadProject, type ProjectRow } from '../Work/work.service';
import { isClosedStage } from '../Work/work.stage';
import { projectTypeFor } from './flow.projectTypes';

// ADR 0102 §5: required files. An order's project type may list files a member must add before submitting a
// Delivery. Each is a link (http or https) or an upload with purpose ORDER_FILE.
//
//   Read      anyone who may open the project (also the download). Nothing else hides them.
//   Add       the order's assignee, or whoever may assign in its team (its Lead, the backup standing in today, a Head
//             or Manager above it, Super Admin). Never a Viewer, never on a closed order.
//   Remove    the same people.

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const ORDER_NOT_FOUND = 'Order not found';
export const ORDER_CLOSED = 'This order is closed.';
export const NOT_YOUR_ORDER = "Only the person assigned to this order or the team's Lead can change this.";
export const NOT_ASKED_FOR = 'This order does not ask for that file.';
export const BAD_LINK = 'Paste the full link, starting with http:// or https://';
export const NOT_AN_UPLOAD = 'The file is not a valid upload';
export const FILE_NOT_FOUND = 'File not found';
export const filesMissingMessage = (labels: string[]) => `Add these files before you send the Delivery: ${labels.join(', ')}.`;

// ───────────────────────── The order and who may work on it (shared with the checklist) ─────────────────────────

export const flowOrderSelect = {
  id: true,
  projectId: true,
  orderNumber: true,
  orderKey: true,
  opsStage: true,
  assigneeId: true,
  deliveredByTeamId: true,
  deliveredBy: true,
  deadlineAt: true,
  projectTypeId: true,
  checklistConfirmedAt: true,
  checklistConfirmedById: true,
  project: { select: { teamId: true, category: true } },
} as const;
export type FlowOrder = Prisma.OrderGetPayload<{ select: typeof flowOrderSelect }>;

/** The order and its project, for someone who may open the project; 404 otherwise, so an id tells nothing. */
export const loadFlowOrder = async (actor: Actor, tree: OrgTree, orderId: string): Promise<{ order: FlowOrder; project: ProjectRow }> => {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: flowOrderSelect });
  if (!order) throw new AppError(404, ORDER_NOT_FOUND);
  const project = await loadProject(workScope(actor, tree), order.projectId, { noTeam: true });
  return { order, project };
};

/** The order's assignee, or whoever may assign in its team. A Viewer never. Closed orders are the caller's check. */
export const mayWorkOnOrder = async (actor: Actor, tree: OrgTree, order: Pick<FlowOrder, 'assigneeId' | 'deliveredByTeamId' | 'deliveredBy' | 'project'>, now: Date = new Date()): Promise<boolean> => {
  if (!isWriter(actor)) return false;
  if (order.assigneeId === actor.id) return true;
  return canLeadTeam(actor, tree, opsTeamOf({ order, project: order.project }), now);
};

/** Loads the order for a change: 403 for someone who may not work on it, 409 once it is closed. */
export const flowOrderForChange = async (actor: Actor, tree: OrgTree, orderId: string, now: Date) => {
  const found = await loadFlowOrder(actor, tree, orderId);
  if (!(await mayWorkOnOrder(actor, tree, found.order, now))) throw new AppError(403, NOT_YOUR_ORDER);
  if (isClosedStage(found.order.opsStage)) throw new AppError(409, ORDER_CLOSED);
  return found;
};

export const orderLabel = (o: { orderNumber: string | null; orderKey: string }) => o.orderNumber ?? o.orderKey;

/** One history line on the order (meta.line is what the thread and the log show). Runs in the caller's transaction. */
export const logFlowEvent = async (
  tx: Tx,
  order: Pick<FlowOrder, 'id' | 'projectId' | 'orderNumber' | 'orderKey'>,
  type: 'CHECKLIST_CONFIRMED' | 'TASK_DONE' | 'TASK_UNDONE' | 'ORDER_FILE_ADDED',
  actorId: string,
  meta: Record<string, unknown> & { line: string },
  at: Date,
) => {
  await tx.workEvent.create({ data: { projectId: order.projectId, orderId: order.id, type, actorId, meta: { side: 'OPERATION', orderId: order.id, orderNumber: orderLabel(order), ...meta } as Prisma.InputJsonValue, createdAt: at } });
  await tx.project.update({ where: { id: order.projectId }, data: { workActivityAt: at } });
};

export const nameOf = async (db: Db, id: string): Promise<string> => (await db.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'Someone';

// ───────────────────────── Reading ─────────────────────────

export type OrderFileRow = { label: string; file: { id: string; url: string | null; key: string | null; name: string | null; addedBy: string; addedAt: Date } | null };
export type OrderFiles = { files: OrderFileRow[]; missing: number; canAdd: boolean };

type TypedOrder = { id: string; projectTypeId: string | null; project: { category: string | null } };

/** The labels the order's project type asks for. */
export const requiredFileLabels = async (db: Db, order: TypedOrder): Promise<string[]> => (await projectTypeFor(order, db))?.requiredFiles ?? [];

/** The required files not added yet. */
export const missingFileLabels = async (db: Db, order: TypedOrder): Promise<string[]> => {
  const labels = await requiredFileLabels(db, order);
  if (labels.length === 0) return [];
  const have = new Set((await db.orderFile.findMany({ where: { orderId: order.id }, select: { label: true } })).map((f) => f.label));
  return labels.filter((l) => !have.has(l));
};

/** ADR 0102 §5: a member's Delivery is refused (422, naming the files) while a required file is missing. */
export const requireOrderFiles = async (orderId: string, db: Db = prisma): Promise<void> => {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { id: true, projectTypeId: true, project: { select: { category: true } } } });
  if (!order) throw new AppError(404, ORDER_NOT_FOUND);
  const missing = await missingFileLabels(db, order);
  if (missing.length) throw new AppError(422, filesMissingMessage(missing));
};

const filesView = async (order: FlowOrder, canAdd: boolean): Promise<OrderFiles> => {
  const [labels, rows] = await Promise.all([
    requiredFileLabels(prisma, order),
    prisma.orderFile.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' }, select: { id: true, label: true, url: true, key: true, name: true, addedById: true, createdAt: true } }),
  ]);
  const people = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.addedById))] } }, select: { id: true, fullName: true } });
  const names = new Map(people.map((u) => [u.id, u.fullName]));
  const byLabel = new Map(rows.map((r) => [r.label, r]));
  // A file added under a label the type no longer asks for is still listed, after the required ones.
  const all = [...labels, ...rows.map((r) => r.label).filter((l) => !labels.includes(l))];
  const files = all.map((label) => {
    const r = byLabel.get(label);
    return { label, file: r ? { id: r.id, url: r.url, key: r.key, name: r.name, addedBy: names.get(r.addedById) ?? 'Someone', addedAt: r.createdAt } : null };
  });
  return { files, missing: labels.filter((l) => !byLabel.has(l)).length, canAdd };
};

export const getOrderFiles = async (actor: Actor, tree: OrgTree, orderId: string, now: Date = new Date()): Promise<OrderFiles> => {
  const { order } = await loadFlowOrder(actor, tree, orderId);
  return filesView(order, !isClosedStage(order.opsStage) && (await mayWorkOnOrder(actor, tree, order, now)));
};

// ───────────────────────── Adding and removing ─────────────────────────

const labelSchema = z.string().trim().min(1).max(60);
export const putFileSchema = z.union([
  z.object({ label: labelSchema, url: z.string().trim().min(1).max(2000) }).strict(),
  z
    .object({
      label: labelSchema,
      key: z.string().min(1).max(400),
      name: z.string().trim().min(1).max(200),
      contentType: z.string().trim().min(1).max(150),
      size: z.number().int().positive().max(MAX_FILE_BYTES, 'Files can be 25 MB at most'),
    })
    .strict(),
]);
export type PutFileBody = z.infer<typeof putFileSchema>;

/** A link is http or https only. */
export const orderFileLink = (raw: string): string => {
  const link = raw.trim();
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new AppError(400, BAD_LINK);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || /\s/.test(link)) throw new AppError(400, BAD_LINK);
  return link;
};

const ALLOWED_TYPES: readonly string[] = FILE_PURPOSES.ORDER_FILE;

/** Adds the file for one required label, or replaces the one already there. */
export const putOrderFile = async (actor: Actor, tree: OrgTree, orderId: string, body: PutFileBody, now: Date = new Date()): Promise<OrderFiles> => {
  const { order, project } = await flowOrderForChange(actor, tree, orderId, now);
  const label = (await requiredFileLabels(prisma, order)).find((l) => l.toLowerCase() === body.label.toLowerCase());
  if (!label) throw new AppError(422, NOT_ASKED_FOR);
  let data: { url: string | null; key: string | null; name: string | null; contentType: string | null; size: number | null };
  if ('url' in body) data = { url: orderFileLink(body.url), key: null, name: null, contentType: null, size: null };
  else {
    // The same ownership check as every other upload: the caller's own key, made for this purpose.
    const key = parseKey(body.key);
    if (!key || key.purpose !== 'ORDER_FILE' || key.uploaderId !== actor.id) throw new AppError(400, NOT_AN_UPLOAD);
    if (!ALLOWED_TYPES.includes(body.contentType)) throw new AppError(400, 'This file type is not allowed');
    data = { url: null, key: body.key, name: stripTags(body.name).trim() || 'file', contentType: body.contentType, size: body.size };
  }
  await prisma.$transaction(async (tx) => {
    // A key already saved on another row is not this upload's to give again.
    if (data.key && (await tx.orderFile.findFirst({ where: { key: data.key, NOT: { orderId, label } }, select: { id: true } }))) throw new AppError(400, NOT_AN_UPLOAD);
    await tx.orderFile.upsert({ where: { orderId_label: { orderId, label } }, create: { orderId, label, ...data, addedById: actor.id, createdAt: now }, update: { ...data, addedById: actor.id, createdAt: now } });
    const byName = await nameOf(tx, actor.id);
    await logFlowEvent(tx, order, 'ORDER_FILE_ADDED', actor.id, { label, byName, line: `${byName} added the file "${label}"` }, now);
  });
  await announceWorkChange(tree, project, actor.id);
  return filesView(order, true);
};

export const deleteOrderFile = async (actor: Actor, tree: OrgTree, orderId: string, fileId: string, now: Date = new Date()): Promise<OrderFiles> => {
  const { order, project } = await flowOrderForChange(actor, tree, orderId, now);
  await prisma.$transaction(async (tx) => {
    const row = await tx.orderFile.findFirst({ where: { id: fileId, orderId }, select: { id: true, label: true } });
    if (!row) throw new AppError(404, FILE_NOT_FOUND);
    await tx.orderFile.delete({ where: { id: row.id } });
    await writeAudit(tx, { entity: 'ORDER', entityId: orderId, action: 'UPDATE', actorId: actor.id, changes: { file: [row.label, null] }, meta: { projectId: order.projectId, orderNumber: orderLabel(order), via: 'ORDER_FILE_REMOVED' } });
  });
  await announceWorkChange(tree, project, actor.id);
  return filesView(order, true);
};

// An order file is opened by its uploader until it is saved on an order, then by everyone who may open the project.
registerDownloadCheck('ORDER_FILE', async (actor, file) => {
  const row = await prisma.orderFile.findUnique({ where: { key: file.key }, select: { order: { select: { projectId: true } } } });
  if (!row) return actor.id === file.uploaderId;
  const scope = workScope(actor, await getOrgTree());
  const visible = await prisma.project.count({ where: { AND: [{ id: row.order.projectId }, projectWhere(scope, { noTeam: true })] } });
  if (visible === 0) throw (await notHeldError(scope, row.order.projectId)) ?? new AppError(404, 'Project not found');
  return true;
});

// ───────────────────────── Route handlers ─────────────────────────

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};
const uuid = z.string().uuid();
export const idParam = (raw: unknown, notFound: string): string => {
  const id = uuid.safeParse(raw);
  if (!id.success) throw new AppError(404, notFound);
  return id.data;
};

/** GET /flow/orders/:orderId/files */
export const getOrderFilesHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await getOrderFiles(actor, tree, idParam(req.params.orderId, ORDER_NOT_FOUND));
  sendResponse(res, { statusCode: 200, success: true, message: 'Order files', data });
});

/** PUT /flow/orders/:orderId/files { label, url } or { label, key, name, contentType, size } */
export const putOrderFileHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await putOrderFile(actor, tree, idParam(req.params.orderId, ORDER_NOT_FOUND), putFileSchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 200, success: true, message: 'File added', data });
});

/** DELETE /flow/orders/:orderId/files/:id */
export const deleteOrderFileHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await deleteOrderFile(actor, tree, idParam(req.params.orderId, ORDER_NOT_FOUND), idParam(req.params.id, FILE_NOT_FOUND));
  sendResponse(res, { statusCode: 200, success: true, message: 'File removed', data });
});
