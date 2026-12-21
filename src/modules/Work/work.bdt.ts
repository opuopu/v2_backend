import { randomUUID } from 'crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { Prisma } from '../../../generated/prisma/client';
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

const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
/** An order is due until the end of its day in Dhaka (UTC+6 all year). */
const endOfDay = (d: string | null): Date | null => (d ? new Date(`${d}T17:59:00.000Z`) : null);
const dayOf = (at: Date | null): string | null => (at ? new Date(at.getTime() + 6 * 3_600_000).toISOString().slice(0, 10) : null);
export const bdtOrderSchema = z
  .object({
    profileId: z.string().uuid(PICK_PROFILE),
    clientName: line(200, 'Enter the client name'),
    // Not known on the first day: BDT fills it in later with Edit order.
    orderId: z
      .string()
      .max(200)
      .transform((s) => stripTags(s).replace(/\s+/g, ' ').trim() || null)
      .pipe(z.string().max(100).nullable())
      .nullish()
      .transform((v) => v ?? null),
    amount: z.number({ required_error: 'Enter the order amount', invalid_type_error: 'Enter the order amount' }).positive('Enter the order amount').max(100_000_000),
    /** The day the client expects it, YYYY-MM-DD in Dhaka; optional. */
    deliveryDate: z
      .string()
      .refine((d) => !d || isDay(d), 'Pick a delivery date')
      .nullish()
      .transform((d) => d || null),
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

const PROFILE_HITS = 10;
/** Letters typed before a profile is suggested. */
export const PROFILE_MIN = 2;

/**
 * Profile names. With `q` (the Add order form): the active profiles with a Sales team whose name holds what was typed,
 * those starting with it first. Without it (the filters): BDT gets only the profiles its orders are on, because it never
 * sees the whole list; the Super Admin gets every one.
 */
export const bdtProfiles = async (actor: Actor, tree: OrgTree, q?: string) => {
  const unitId = requireBdt(actor, tree);
  const select = { id: true, name: true } as const;
  if (q === undefined) return prisma.profile.findMany({ where: isSuperAdmin(actor) ? usable : { projects: { some: { teamId: unitId, ...bdtProject } } }, orderBy: { name: 'asc' }, select });
  const term = q.trim().toLowerCase();
  if (term.length < PROFILE_MIN) return [];
  const hits = await prisma.profile.findMany({ where: { ...usable, name: { contains: term, mode: 'insensitive' } }, orderBy: { name: 'asc' }, select });
  const first = (name: string) => (name.toLowerCase().startsWith(term) ? 0 : 1);
  return hits.sort((a, b) => first(a.name) - first(b.name)).slice(0, PROFILE_HITS);
};

const sameOrderId = async (tx: Prisma.TransactionClient, unitId: string, orderNumber: string | null, but?: string) => {
  if (!orderNumber) return;
  await tx.$executeRaw`select pg_advisory_xact_lock(${LOCK_KEY})`;
  const same = await tx.order.findFirst({ where: { deliveredByTeamId: unitId, orderNumber: { equals: orderNumber, mode: 'insensitive' }, ...(but ? { id: { not: but } } : {}) }, select: { id: true } });
  if (same) throw new AppError(409, ORDER_EXISTS);
};

const keyOf = (orderKey: string, clientName: string, profileName: string) => ['bdt', orderKey, clientName, profileName].join('|').toLowerCase();
const linkEvent = (tx: Prisma.TransactionClient, projectId: string, orderId: string, url: string, orderNumber: string | null, at: Date) =>
  tx.workEvent.create({ data: { projectId, orderId, type: 'INSTRUCTION_SHEET', actorId: null, meta: { url, label: 'Special order document', orderId, orderNumber }, createdAt: at } });
/** What the BDT log shows of an order; written again on every edit, so the log keeps the last values. */
const logMeta = (projectId: string, body: BdtOrderBody, profile: { id: string; name: string }, cents: bigint) => ({ bdt: true, projectId, orderNumber: body.orderId, clientName: body.clientName, profileId: profile.id, profileName: profile.name, valueCents: cents.toString() });

export const addBdtOrder = async (actor: Actor, tree: OrgTree, body: BdtOrderBody, now: Date = new Date()) => {
  const unitId = requireBdt(actor, tree);
  const profile = await prisma.profile.findFirst({ where: { id: body.profileId, ...usable }, select: { id: true, name: true } });
  if (!profile) throw new AppError(400, PICK_PROFILE);
  const cents = BigInt(Math.round(body.amount * 100));
  const url = body.documentUrl || null;
  // The day in Dhaka; a date column keeps the UTC day of what it is given.
  const today = new Date(now.getTime() + 6 * 3_600_000);

  const out = await prisma.$transaction(async (tx) => {
    await sameOrderId(tx, unitId, body.orderId);
    const orderKey = body.orderId ?? randomUUID();
    const unit = await tx.orgUnit.findUniqueOrThrow({ where: { id: unitId }, select: { name: true } });
    const p = await tx.project.create({
      data: {
        projectKey: keyOf(orderKey, body.clientName, profile.name),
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
        orderKey,
        deadlineAt: endOfDay(body.deliveryDate),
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
    if (url) await linkEvent(tx, p.id, order.id, url, body.orderId, now);
    await writeAudit(tx, { entity: 'ORDER', entityId: order.id, action: 'CREATE', actorId: actor.id, meta: logMeta(p.id, body, profile, cents) });
    const notice = await workNotice(
      tx,
      tree,
      await tx.project.findUniqueOrThrow({ where: { id: p.id }, select: noticeProjectSelect }),
      { type: NOTIFICATION_TYPE.ORDER_ADDED, to: ['OPERATION', 'SALES'], fromSide: 'OPERATION', actorId: actor.id, popup: true, extra: { orderId: order.id } },
      now,
    );
    return { projectId: p.id, orderId: order.id, publish: notice.publish };
  });
  await out.publish();
  return { projectId: out.projectId, orderId: out.orderId };
};

const editable = { select: { id: true, projectId: true, orderNumber: true, orderKey: true, opsStage: true, deadlineAt: true, valueCents: true, instructionUrl: true, project: { select: { clientUserId: true, profileName: true, profile: { select: { id: true, name: true } } } } } } as const;

/** The values of the Edit order form. */
export const bdtOrder = async (actor: Actor, tree: OrgTree, orderId: string) => {
  requireBdt(actor, tree);
  const o = await prisma.order.findFirst({ where: { id: orderId, project: bdtProject }, ...editable });
  if (!o) throw new AppError(404, 'Order not found');
  return { orderId: o.id, projectId: o.projectId, profile: o.project.profile, clientName: o.project.clientUserId, orderNumber: o.orderNumber, amount: Number(o.valueCents ?? 0) / 100, deliveryDate: dayOf(o.deadlineAt), documentUrl: o.instructionUrl };
};

/**
 * Anyone in BDT corrects an order or fills in its Order ID; deleting stays with the Super Admin. With another profile the
 * order moves to the Sales team of that profile, which is told as if it were new.
 */
export const editBdtOrder = async (actor: Actor, tree: OrgTree, orderId: string, body: BdtOrderBody, now: Date = new Date()) => {
  const unitId = requireBdt(actor, tree);
  const cents = BigInt(Math.round(body.amount * 100));
  const url = body.documentUrl || null;
  const publish = await prisma.$transaction(async (tx) => {
    // One edit at a time, so the "before" of the audit line is what the edit replaced.
    await tx.$executeRaw`select 1 from "orders" where "id" = ${orderId}::uuid for update`;
    const o = await tx.order.findFirst({ where: { id: orderId, project: bdtProject }, ...editable });
    if (!o) throw new AppError(404, 'Order not found');
    const moved = o.project.profile?.id !== body.profileId;
    // The profile it is on already may have been switched off since.
    const profile = moved ? await tx.profile.findFirst({ where: { id: body.profileId, ...usable }, select: { id: true, name: true } }) : o.project.profile;
    if (!profile) throw new AppError(400, PICK_PROFILE);
    await sameOrderId(tx, unitId, body.orderId, o.id);
    const before = { orderNumber: o.orderNumber, clientName: o.project.clientUserId, profileName: o.project.profile?.name ?? o.project.profileName, valueCents: o.valueCents?.toString() ?? null, deliveryDate: dayOf(o.deadlineAt), documentUrl: o.instructionUrl };
    const after = { orderNumber: body.orderId, clientName: body.clientName, profileName: profile.name, valueCents: cents.toString(), deliveryDate: body.deliveryDate, documentUrl: url };
    const changes = Object.fromEntries((Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]).map((k) => [k, [before[k], after[k]]]));
    if (Object.keys(changes).length === 0) return null;
    await tx.order.update({ where: { id: o.id }, data: { orderNumber: body.orderId, valueCents: cents, deadlineAt: endOfDay(body.deliveryDate), instructionUrl: url } });
    await tx.project.update({
      where: { id: o.projectId },
      data: { projectKey: keyOf(o.orderKey, body.clientName, profile.name), name: projectName(body.clientName, profile.name, cents), totalValueCents: cents, profileName: profile.name, profileId: profile.id, clientUserId: body.clientName, instructionUrl: url },
    });
    if (url && url !== o.instructionUrl) await linkEvent(tx, o.projectId, o.id, url, body.orderId, now);
    await writeAudit(tx, { entity: 'ORDER', entityId: o.id, action: 'UPDATE', actorId: actor.id, changes, meta: logMeta(o.projectId, body, profile, cents) });
    if (!moved || o.opsStage === 'DELIVERED') return null;
    const notice = await workNotice(
      tx,
      tree,
      await tx.project.findUniqueOrThrow({ where: { id: o.projectId }, select: noticeProjectSelect }),
      { type: NOTIFICATION_TYPE.ORDER_ADDED, to: ['SALES'], fromSide: 'OPERATION', actorId: actor.id, popup: true, extra: { orderId: o.id } },
      now,
    );
    return notice.publish;
  });
  await publish?.();
  return bdtOrder(actor, tree, orderId);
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
  // One line an order: who added it and when, with the values of its last edit.
  const has = (value: Prisma.Sql) => Prisma.sql`strpos(lower(coalesce(${value}, '')), lower(${q ?? ''})) > 0`;
  const lines = Prisma.sql`
    from "audit_logs" c
    join lateral (
      select x."meta" from "audit_logs" x
      where x."entity" = 'ORDER' and x."entityId" = c."entityId" and x."action" in ('CREATE', 'UPDATE') and x."meta"->>'bdt' = 'true'
      order by x."id" desc limit 1
    ) l on true
    left join "users" u on u."id" = c."actorId"
    where c."entity" = 'ORDER' and c."action" = 'CREATE' and c."meta"->>'bdt' = 'true'
    ${profileId ? Prisma.sql`and l."meta"->>'profileId' = ${profileId}` : Prisma.empty}
    ${added?.gte ? Prisma.sql`and c."createdAt" >= ${added.gte}` : Prisma.empty}
    ${added?.lt ? Prisma.sql`and c."createdAt" < ${added.lt}` : Prisma.empty}
    ${q ? Prisma.sql`and (${has(Prisma.sql`l."meta"->>'orderNumber'`)} or ${has(Prisma.sql`l."meta"->>'clientName'`)} or ${has(Prisma.sql`u."fullName"`)})` : Prisma.empty}`;
  type Line = { id: bigint; entityId: string; createdAt: Date; meta: { orderNumber?: string | null; clientName?: string; profileName?: string }; addedBy: string | null };
  const [[{ total }], rows] = await prisma.$transaction([
    prisma.$queryRaw<{ total: number }[]>`select count(*)::int as total ${lines}`,
    prisma.$queryRaw<Line[]>`select c."id", c."entityId", c."createdAt", l."meta", u."fullName" as "addedBy" ${lines} order by c."id" desc limit ${limit} offset ${skip}`,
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
      const m = r.meta;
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
        addedBy: r.addedBy,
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

/** GET /work/bdt/profiles?q */
export const bdtProfilesHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles', data: await bdtProfiles(actor, tree, typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : undefined) });
});

/** GET /work/bdt/log?q&profileId&from&to&page&limit */
export const bdtLogHandler = catchAsync(async (req: Request, res) => {
  const { items, meta } = await bdtLog(caller(req).actor, req.query);
  sendResponse(res, { statusCode: 200, success: true, message: 'BDT orders added', meta, data: { items } });
});

const orderIdOf = (req: Request) => z.string().uuid().parse(req.params.orderId);

/** GET /work/bdt/orders/:orderId */
export const bdtOrderHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  requireBdt(actor, tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Order', data: await bdtOrder(actor, tree, orderIdOf(req)) });
});

/** PUT /work/bdt/orders/:orderId, the whole form again. */
export const editBdtOrderHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  requireBdt(actor, tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Order saved', data: await editBdtOrder(actor, tree, orderIdOf(req), bdtOrderSchema.parse(req.body)) });
});

/** DELETE /work/bdt/orders/:orderId */
export const deleteBdtOrderHandler = catchAsync(async (req: Request, res) => {
  await deleteBdtOrder(caller(req).actor, orderIdOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Order deleted', data: null });
});

/** POST /work/bdt/orders { profileId, clientName, orderId?, amount, deliveryDate?, documentUrl? } */
export const addBdtOrderHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  requireBdt(actor, tree);
  sendResponse(res, { statusCode: 201, success: true, message: 'Order added', data: await addBdtOrder(actor, tree, bdtOrderSchema.parse(req.body)) });
});
