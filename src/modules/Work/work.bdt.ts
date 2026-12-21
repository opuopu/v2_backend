import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isBdtMember, isSuperAdmin, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { isWebUrl } from '../../lib/webUrl';
import catchAsync from '../../utils/catchAsync';
import { dayParam, dhakaDayRange } from '../../utils/dayRange';
import { buildMeta, getPagination } from '../../utils/pagination';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { projectName } from '../Sync/project.name';
import { bdtTeamOf } from './work.access';
import { logEvent } from './work.actions';
import { bdtProject, removeBdtProject } from './work.bdtCleanup';
import { noticeProjectSelect, workNotice } from './work.notify';
import { recomputeCurrentOrder } from './work.orderSync';

// ADR 0104: BDT adds its own orders in the portal. One order is one project of its own whose Operation side is the BDT
// department, so its conversation, its Delivery and the rules of who sees it are the ones every other order has. It has
// no row in the KAM sheet: its key starts with "bdt|", which no sheet row can have, and its Order ID is kept on the
// order only, so a sheet row with the same number is still imported as its own project.

export const BDT_ONLY = 'Only BDT can add an order here';
export const NO_BDT = 'The BDT department is not set up yet. Ask the Super Admin.';
export const PICK_PROFILE = 'Pick a profile from the list';
export const ORDER_EXISTS = 'This Order ID is already added';
/** Serialises two people adding the same Order ID at once. */
const LOCK_KEY = 1040104;

const line = (max: number, empty: string) => z.string().transform((s) => stripTags(s).replace(/\s+/g, ' ').trim()).pipe(z.string().min(1, empty).max(max));

export const bdtOrderSchema = z
  .object({
    profileId: z.string().uuid(PICK_PROFILE),
    clientName: line(200, 'Enter the client name'),
    orderId: line(100, 'Enter the Order ID'),
    amount: z.number({ required_error: 'Enter the order amount', invalid_type_error: 'Enter the order amount' }).positive('Enter the order amount').max(100_000_000),
    documentUrl: z
      .string()
      .trim()
      .max(2000)
      .refine((u) => !u || isWebUrl(u), 'Paste the full link, starting with http:// or https://')
      .optional(),
  })
  .strict();
export type BdtOrderBody = z.infer<typeof bdtOrderSchema>;

const requireBdt = (actor: Actor, tree: OrgTree): string => {
  if (!isWriter(actor) || !(isSuperAdmin(actor) || isBdtMember(actor, tree))) throw new AppError(403, BDT_ONLY);
  const unitId = bdtTeamOf(tree);
  if (!unitId) throw new AppError(409, NO_BDT);
  return unitId;
};

const usable = { isActive: true, salesTeamId: { not: null } } satisfies Prisma.ProfileWhereInput;

/** The profiles an order can be added on: active, and with a Sales team that will see it. Names only. */
export const bdtProfiles = async (actor: Actor, tree: OrgTree) => {
  requireBdt(actor, tree);
  return prisma.profile.findMany({ where: usable, orderBy: { name: 'asc' }, select: { id: true, name: true } });
};

export const addBdtOrder = async (actor: Actor, tree: OrgTree, body: BdtOrderBody, now: Date = new Date()) => {
  const unitId = requireBdt(actor, tree);
  const profile = await prisma.profile.findFirst({ where: { id: body.profileId, ...usable }, select: { id: true, name: true } });
  if (!profile) throw new AppError(400, PICK_PROFILE);
  const cents = BigInt(Math.round(body.amount * 100));
  const url = body.documentUrl || null;
  // The day in Dhaka; a date column keeps the UTC day of what it is given.
  const today = new Date(now.getTime() + 6 * 3_600_000);

  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`select pg_advisory_xact_lock(${LOCK_KEY})`;
    const same = await tx.order.findFirst({ where: { deliveredByTeamId: unitId, orderNumber: { equals: body.orderId, mode: 'insensitive' } }, select: { id: true } });
    if (same) throw new AppError(409, ORDER_EXISTS);
    const unit = await tx.orgUnit.findUniqueOrThrow({ where: { id: unitId }, select: { name: true } });
    const p = await tx.project.create({
      data: {
        projectKey: ['bdt', body.orderId, body.clientName, profile.name].join('|').toLowerCase(),
        name: projectName(body.clientName, profile.name, cents),
        totalValueCents: cents,
        sourceId: null,
        origin: 'PORTAL',
        createdById: actor.id,
        rowHash: '',
        profileName: profile.name,
        profileId: profile.id,
        clientUserId: body.clientName,
        deliveredBy: unit.name,
        teamId: unitId,
        status: 'WIP',
        orderDate: today,
        instructionUrl: url,
        lastSyncedAt: now,
        workActivityAt: now,
      },
      select: { id: true },
    });
    // BDT has no team, member or checklist step: the order starts at Work, with the person who added it.
    const order = await tx.order.create({
      data: {
        projectId: p.id,
        orderKey: body.orderId,
        orderNumber: body.orderId,
        startDate: today,
        valueCents: cents,
        deliveredBy: unit.name,
        deliveredByTeamId: unitId,
        instructionUrl: url,
        kamStatus: 'WIP',
        opsStage: 'IN_PROGRESS',
        assigneeId: actor.id,
        assignedAt: now,
        checklistConfirmedAt: now,
        checklistConfirmedById: actor.id,
      },
      select: { id: true },
    });
    await recomputeCurrentOrder(tx, p.id);
    await logEvent(tx, { projectId: p.id, orderId: order.id, type: 'PROJECT_CREATED', actorId: actor.id, side: 'OPERATION' }, now);
    if (url) await tx.workEvent.create({ data: { projectId: p.id, orderId: order.id, type: 'INSTRUCTION_SHEET', actorId: null, meta: { url, label: 'Special order document', orderId: order.id, orderNumber: body.orderId }, createdAt: now } });
    await writeAudit(tx, { entity: 'ORDER', entityId: order.id, action: 'CREATE', actorId: actor.id, meta: { bdt: true, projectId: p.id, orderNumber: body.orderId, clientName: body.clientName, profileId: profile.id, profileName: profile.name, valueCents: cents.toString() } });
    const notice = await workNotice(
      tx,
      tree,
      await tx.project.findUniqueOrThrow({ where: { id: p.id }, select: noticeProjectSelect }),
      { type: NOTIFICATION_TYPE.ORDER_ADDED, to: ['OPERATION', 'SALES'], fromSide: 'OPERATION', actorId: actor.id, popup: true, extra: { orderId: order.id, orderNumber: body.orderId } },
      now,
    );
    return { projectId: p.id, orderId: order.id, publish: notice.publish };
  });
  await out.publish();
  return { projectId: out.projectId, orderId: out.orderId };
};

/** A wrong order is deleted by the Super Admin only, with its messages and files. The log keeps its line as Deleted. */
export const deleteBdtOrder = async (actor: Actor, orderId: string) => {
  if (!isSuperAdmin(actor)) throw new AppError(403, 'Only the Super Admin can delete an order');
  const order = await prisma.order.findFirst({ where: { id: orderId, project: bdtProject }, select: { id: true, projectId: true, orderNumber: true } });
  if (!order) throw new AppError(404, 'Order not found');
  await removeBdtProject(order.projectId, bdtProject, (tx) =>
    writeAudit(tx, { entity: 'ORDER', entityId: order.id, action: 'DELETE', actorId: actor.id, meta: { bdt: true, projectId: order.projectId, orderNumber: order.orderNumber } }),
  );
};

/** q: Order ID, client name, or who added it. from and to are Dhaka days, both included. */
const logFilterSchema = z.object({ q: z.string().trim().max(100).optional(), profileId: z.string().uuid().optional(), from: dayParam, to: dayParam });

/**
 * What stays of a BDT order for good: who added which order on which profile, and when. The order and its conversation go
 * 30 days after delivery (work.bdtCleanup.ts). Super Admin only.
 */
export const bdtLog = async (actor: Actor, query: Record<string, unknown>) => {
  if (!isSuperAdmin(actor)) throw new AppError(403, 'Only the Super Admin can see this');
  const { page, limit, skip } = getPagination(query);
  const { q, profileId, from, to } = logFilterSchema.parse(query);
  const added = dhakaDayRange(from, to);
  const holds = (key: string, text: string): Prisma.AuditLogWhereInput => ({ meta: { path: [key], string_contains: text, mode: 'insensitive' } });
  const where: Prisma.AuditLogWhereInput = {
    entity: 'ORDER',
    action: 'CREATE',
    AND: [
      { meta: { path: ['bdt'], equals: true } },
      profileId ? { meta: { path: ['profileId'], equals: profileId } } : {},
      q ? { OR: [holds('orderNumber', q), holds('clientName', q), { actor: { fullName: { contains: q, mode: 'insensitive' } } }] } : {},
    ],
    ...(added ? { createdAt: added } : {}),
  };
  const [total, rows] = await prisma.$transaction([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: { id: 'desc' }, skip, take: limit, select: { id: true, entityId: true, meta: true, createdAt: true, actor: { select: { fullName: true } } } }),
  ]);
  const ids = rows.map((r) => r.entityId);
  const [orders, deletions] = await Promise.all([
    prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, projectId: true, opsStage: true } }),
    prisma.auditLog.findMany({ where: { entity: 'ORDER', action: 'DELETE', entityId: { in: ids } }, select: { entityId: true } }),
  ]);
  const deleted = new Set(deletions.map((d) => d.entityId));
  const left = new Map(orders.map((o) => [o.id, o]));
  return {
    meta: buildMeta(page, limit, total),
    items: rows.map((r) => {
      const m = r.meta as { orderNumber?: string; clientName?: string; profileName?: string };
      const order = left.get(r.entityId);
      const now = order?.opsStage;
      return {
        id: r.id.toString(),
        orderId: r.entityId,
        // Null once the order is gone: there is nothing left to open.
        projectId: order?.projectId ?? null,
        orderNumber: m.orderNumber ?? null,
        client: m.clientName ?? null,
        profile: m.profileName ?? null,
        addedBy: r.actor?.fullName ?? null,
        addedAt: r.createdAt,
        state: !now ? (deleted.has(r.entityId) ? ('DELETED' as const) : ('REMOVED' as const)) : now === 'DELIVERED' ? ('DELIVERED' as const) : ('WIP' as const),
      };
    }),
  };
};

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** GET /work/bdt/profiles */
export const bdtProfilesHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles', data: await bdtProfiles(actor, tree) });
});

/** GET /work/bdt/log?q&profileId&from&to&page&limit */
export const bdtLogHandler = catchAsync(async (req: Request, res) => {
  const { items, meta } = await bdtLog(caller(req).actor, req.query);
  sendResponse(res, { statusCode: 200, success: true, message: 'BDT orders added', meta, data: { items } });
});

/** DELETE /work/bdt/orders/:orderId */
export const deleteBdtOrderHandler = catchAsync(async (req: Request, res) => {
  await deleteBdtOrder(caller(req).actor, z.string().uuid().parse(req.params.orderId));
  sendResponse(res, { statusCode: 200, success: true, message: 'Order deleted', data: null });
});

/** POST /work/bdt/orders { profileId, clientName, orderId, amount, documentUrl? } */
export const addBdtOrderHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  requireBdt(actor, tree);
  sendResponse(res, { statusCode: 201, success: true, message: 'Order added', data: await addBdtOrder(actor, tree, bdtOrderSchema.parse(req.body)) });
});
