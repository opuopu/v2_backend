import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import { TURN_TIMERS } from '../../config/turn';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { memberIdsOf, opsLeadsOf, opsTeamOf, salesLeadsOf } from '../Ticket/ticket.owner';
import { actingSide, isBdtProject, otherSide, workScope, type Side } from './work.access';
import { announceWorkChange } from './work.notify';
import { requireThreadOpen } from './work.archive';
import { loadProject, NOT_FOUND, sidesOf } from './work.service';
import { requestInfoClosed, requestInfoOpened, setOpsStage, type Announce } from './work.stage';
import { stripTags } from '../../lib/sanitize';
import { SENT_PROOF_MAX_BYTES } from '../File/file.constant';
import { parseKey } from '../File/file.service';
import { turnView } from './work.threads';

// T-333 / ADR 0070: whose turn it is in each project thread. One `thread_turns` row per project.
//
//   moveTurn     every post moves it: a post from one side makes the thread wait on the other side. Several posts in a
//                row from the same side keep one waiting period (`since` stays at the first one). Runs in the posting
//                transaction. An Operation Request info also puts the order in Waiting on Sales until the turn leaves
//                Sales (ADR 0070 §8).
//   turnAction   the buttons (ADR 0073, client rule 2026-12-14): the receiver's Acknowledged and Done, and Sent to client
//                (Sales only, FEATURE_CLIENT_UPDATES), only write a line under the latest message; the thread keeps
//                waiting. Only Close (either side, the ⋯ menu) ends the ticket. The thread history is never deleted.
//   runTurnTimers  the minute job: the reminder and the escalation of each waiting period, once each, to the person
//                the thread waits on at that moment (worked out now, never stored: ADR 0070 §10).

type Tx = Prisma.TransactionClient;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const NOTHING_WAITING = 'Nothing is waiting on you in this thread.';
export const ALREADY_MARKED = 'This message is already marked that way.';
// ADR 0085: the action is shown as "Close": it ends the ticket; the thread stays in Projects.
export const NOTHING_TO_CLEAR = 'There is no open ticket to close in this thread.';
export const ONLY_SALES_SENDS = 'Only Sales can mark a message sent to the client.';
const VIEW_ONLY = 'You have view-only access.';
const READ_ONLY = 'You can only view this project';

/**
 * ADR 0070 §8: the orders an Operation Request info put in Waiting on Sales during this waiting period on Sales. The row
 * keeps only the last one (`holdOrderId`), so the others are found by their Request info posts since the period began.
 */
const heldOrderIds = async (tx: Tx, projectId: string, holdOrderId: string, since: Date | null): Promise<string[]> => {
  const others = since
    ? await tx.order.findMany({
        where: { projectId, opsStage: 'WAITING_ON_SALES', workItems: { some: { kind: 'ASK_FEEDBACK', fromSide: 'OPERATION', createdAt: { gte: since } } } },
        orderBy: { id: 'asc' },
        select: { id: true },
      })
    : [];
  return [...new Set([holdOrderId, ...others.map((o) => o.id)])];
};

/** The turn left Sales: every order held in Waiting on Sales goes back to its stage (requestInfoClosed for each). */
const releaseHeldOrders = async (tx: Tx, projectId: string, holdOrderId: string, since: Date | null, at: Date): Promise<Announce[]> => {
  const out: Announce[] = [];
  for (const id of await heldOrderIds(tx, projectId, holdOrderId, since)) {
    const back = await requestInfoClosed(tx, id, at);
    if (back) out.push(back);
  }
  return out;
};

/**
 * Moves the turn after a post by `side`. `itemId` is the post (null for an action with no bubble, such as Submit for
 * QC). Returns the stage changes to publish after commit.
 */
export const moveTurn = async (
  tx: Tx,
  post: { projectId: string; side: Side; itemId: string | null; kind?: string | null; orderId?: string | null; actorId?: string | null; at: Date },
): Promise<Announce[]> => {
  const waitOn = otherSide(post.side);
  const at = post.at;
  // Create the row if needed, lock it and read it in one statement (ADR 0110): ON CONFLICT DO UPDATE takes the row
  // lock, so two posts at once cannot both start a waiting period, and RETURNING gives the locked row's values.
  const [cur] = await tx.$queryRaw<{ side: Side | null; since: Date | null; latestItemId: string | null; holdOrderId: string | null }[]>`
    INSERT INTO "thread_turns" ("projectId", "activityAt", "updatedAt") VALUES (${post.projectId}::uuid, ${at}, ${at})
    ON CONFLICT ("projectId") DO UPDATE SET "projectId" = EXCLUDED."projectId"
    RETURNING "side"::text AS "side", "since", "latestItemId"::text AS "latestItemId", "holdOrderId"::text AS "holdOrderId"`;
  const out: Announce[] = [];
  const asksSales = post.side === 'OPERATION' && post.kind === 'ASK_FEEDBACK' && !!post.orderId;
  if (cur.side === waitOn) {
    await tx.threadTurn.update({
      where: { projectId: post.projectId },
      data: { latestItemId: post.itemId ?? cur.latestItemId, activityAt: at, ...(asksSales ? { holdOrderId: post.orderId } : {}) },
    });
  } else {
    // A new waiting period: the receiver answered, or the thread was All clear.
    const answered = cur.side === post.side;
    await tx.threadTurn.update({
      where: { projectId: post.projectId },
      data: {
        side: waitOn,
        since: at,
        latestItemId: post.itemId ?? cur.latestItemId,
        activityAt: at,
        remindedAt: null,
        escalatedAt: null,
        holdOrderId: asksSales ? post.orderId : null,
        ...(answered ? { clearedAt: at, clearedById: post.actorId ?? null, clearedHow: 'REPLY' as const } : {}),
      },
    });
    // 2026-12-14: a thread that waited on nobody (new, or closed) opens a ticket: a log line both sides see.
    if (!cur.side) {
      await tx.workEvent.create({
        data: {
          projectId: post.projectId,
          itemId: post.itemId,
          orderId: post.orderId ?? null,
          type: 'TICKET_OPENED',
          actorId: post.actorId ?? null,
          meta: { type: 'THREAD', side: waitOn, line: `Ticket opened · waiting on ${waitOn === 'OPERATION' ? 'Operation' : 'Sales'}` },
          createdAt: at,
        },
      });
    }
    // The turn left Sales: every order held in Waiting on Sales goes back to its stage.
    if (cur.side === 'SALES' && cur.holdOrderId) out.push(...(await releaseHeldOrders(tx, post.projectId, cur.holdOrderId, cur.since, at)));
  }
  if (asksSales) {
    const moved = await requestInfoOpened(tx, post.orderId!, at);
    if (moved) out.push(moved);
  }
  return out;
};

// ───────────────────────── The receiver's buttons ─────────────────────────

export const TURN_ACTIONS = ['ACKNOWLEDGED', 'DONE', 'CLEAR', 'SENT_TO_CLIENT'] as const;
export type TurnAction = (typeof TURN_ACTIONS)[number];
type ClearHow = 'ACKNOWLEDGED' | 'DONE' | 'CLEARED' | 'SENT_TO_CLIENT';
const HOW_OF: Record<TurnAction, ClearHow> = { ACKNOWLEDGED: 'ACKNOWLEDGED', DONE: 'DONE', CLEAR: 'CLEARED', SENT_TO_CLIENT: 'SENT_TO_CLIENT' };
/** Marked by the receiver: no waiting side, not in the Clear tab. Clear may still move it there. */
export const MARKED_HOWS: readonly string[] = ['ACKNOWLEDGED', 'DONE', 'SENT_TO_CLIENT'];

/** "3:40 PM", Asia/Dhaka. */
const dhakaTime = (d: Date) => {
  const t = new Date(d.getTime() + 6 * HOUR);
  const h = t.getUTCHours();
  return `${h % 12 || 12}:${String(t.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

/** ADR 0102 §15: the thread's order that Sales has to send now (the latest message's order first), and its passed Delivery. */
const orderToSend = async (tx: Tx, projectId: string, latestItemId: string | null, bdt: boolean): Promise<{ id: string; itemId: string | null; endsHere: boolean; bdt: boolean } | null> => {
  const [orders, item, project] = await Promise.all([
    tx.order.findMany({ where: { projectId, opsStage: 'DELIVERY_REQUESTED' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, kamStatus: true, sourceId: true } }),
    latestItemId ? tx.workItem.findUnique({ where: { id: latestItemId }, select: { orderId: true } }) : Promise.resolve(null),
    tx.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } }),
  ]);
  const order = orders.find((o) => o.id === item?.orderId) ?? orders.find((o) => o.id === project?.currentOrderId) ?? orders[0];
  if (!order) return null;
  const delivery = await tx.workItem.findFirst({ where: { orderId: order.id, updateType: 'DELIVERY', ...(bdt ? {} : { qcState: 'PASSED' as const }), cancelledAt: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
  // A maintenance or BDT (ADR 0104) order made in the portal has no sheet row that could ever turn it Delivered.
  return { id: order.id, itemId: delivery?.id ?? null, endsHere: bdt || (order.kamStatus === 'MAINTENANCE' && !order.sourceId), bdt };
};

export const SENT_PROOF_NEEDED = 'Add a screenshot of the sent message as proof';
export const SENT_PROOF_NOT_UPLOAD = 'The proof is not a valid upload';

export const turnAction = async (actor: Actor, tree: OrgTree, projectId: string, action: TurnAction, now: Date = new Date(), proof?: SentProof) => {
  if (action === 'SENT_TO_CLIENT') {
    if (!proof) throw new AppError(400, SENT_PROOF_NEEDED);
    const k = parseKey(proof.key);
    if (!k || k.purpose !== 'SENT_PROOF' || k.uploaderId !== actor.id) throw new AppError(400, SENT_PROOF_NOT_UPLOAD);
  } else if (proof) throw new AppError(400, 'Only Sent to client takes proof');
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  if (actor.systemRole === 'VIEWER') throw new AppError(403, VIEW_ONLY);
  const side = actingSide(actor, scope, sidesOf(p));
  if (!side) throw new AppError(403, READ_ONLY);
  // ADR 0097 §3: a read-only (archived) thread takes no marks or Close, so they cannot move its lock date.
  await requireThreadOpen(p, now);
  // ADR 0095 §5: Sent to client is always offered to Sales, whatever FEATURE_CLIENT_UPDATES says.
  if (action === 'SENT_TO_CLIENT' && side !== 'SALES') throw new AppError(403, ONLY_SALES_SENDS);
  const later: Announce[] = [];
  const afterClose: (() => Promise<void>)[] = [];
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "thread_turns" WHERE "projectId" = ${projectId}::uuid FOR UPDATE`;
    const cur = await tx.threadTurn.findUnique({ where: { projectId } });
    if (action === 'CLEAR') {
      // Either side: a waiting thread, or one the receiver marked. A cleared or never-used thread has nothing to clear.
      // ADR 0095 §6: only an open ticket (the thread waits on a side) can be closed.
      if (!cur || !cur.side) throw new AppError(409, NOTHING_TO_CLEAR);
    }
    // An order that waits to be sent can be marked whoever wrote last, so a Sales reply does not take the button away.
    const toSend = action === 'SENT_TO_CLIENT' ? await orderToSend(tx, projectId, cur?.latestItemId ?? null, isBdtProject(scope, sidesOf(p))) : null;
    if (action !== 'CLEAR' && (!cur || (cur.side !== side && !toSend))) throw new AppError(409, NOTHING_WAITING);
    const how = HOW_OF[action];
    const by = (await tx.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }))?.fullName ?? 'Someone';
    // 2026-12-14 client rule: Acknowledged, Done and Sent to client never close the ticket. They only write a line
    // under the latest message; the thread keeps waiting until someone presses Close ticket.
    if (action !== 'CLEAR') {
      const itemId = toSend?.itemId ?? cur!.latestItemId;
      const already = await tx.workEvent.findFirst({
        where: { projectId, itemId, type: 'TURN_CLEARED', actorId: actor.id, meta: { path: ['how'], equals: how } },
        select: { id: true },
      });
      if (already) throw new AppError(409, ALREADY_MARKED);
      const line = how === 'SENT_TO_CLIENT' ? `Sent by ${by} at ${dhakaTime(now)}` : `${how === 'ACKNOWLEDGED' ? 'Acknowledged' : 'Done'} by ${by} · ${dhakaTime(now)}`;
      await tx.workEvent.create({
        data: {
          projectId,
          itemId,
          orderId: toSend?.id ?? null,
          type: 'TURN_CLEARED',
          actorId: actor.id,
          meta: { side, how, by, line, marked: true, ...(proof ? { proof: { key: proof.key, name: stripTags(proof.name), contentType: proof.contentType, size: proof.size } } : {}) },
          createdAt: now,
        },
      });
      if (toSend) {
        // Sending it is what Request delivery asked for.
        const { closeTicketsByCause } = await import('../Ticket/ticket.service');
        const asked = await tx.ticket.findMany({ where: { orderId: toSend.id, status: 'OPEN', type: 'REQUEST_DELIVERY' }, select: { id: true } });
        afterClose.push(...(await closeTicketsByCause(tx, asked.map((t) => t.id), actor.id, side, now)));
        if (toSend.endsHere) {
          const moved = await setOpsStage(tx, { orderId: toSend.id, to: 'DELIVERED', actorId: actor.id, byName: by, at: now, onlyFrom: ['DELIVERY_REQUESTED'] });
          if (moved) later.push(moved);
          if (toSend.bdt) {
            await tx.order.update({ where: { id: toSend.id }, data: { kamStatus: 'DELIVERED' } });
            await tx.project.update({ where: { id: projectId }, data: { status: 'DELIVERED' } });
          }
        }
      }
      await tx.threadTurn.update({ where: { projectId }, data: { activityAt: now } });
      await tx.project.update({ where: { id: projectId }, data: { workActivityAt: now } });
      await writeAudit(tx, { entity: 'PROJECT', entityId: projectId, action: 'STATUS_CHANGE', actorId: actor.id, meta: { turn: how, side } });
      return;
    }
    await tx.threadTurn.update({
      where: { projectId },
      data: { side: null, since: null, onItById: null, onItUntil: null, remindedAt: null, escalatedAt: null, holdOrderId: null, clearedAt: now, clearedById: actor.id, clearedHow: how },
    });
    if (cur!.side === 'SALES' && cur!.holdOrderId) later.push(...(await releaseHeldOrders(tx, projectId, cur!.holdOrderId, cur!.since, now)));
    // ADR 0097 §6: Close also closes the thread's person tickets (Request info, Request delivery, Client wants update),
    // so their reminders and escalations stop. A Client issue stays open until Resolve with proof.
    const { closeTicketsByCause } = await import('../Ticket/ticket.service');
    const personal = await tx.ticket.findMany({ where: { projectId, status: 'OPEN', type: { in: ['REQUEST_INFO', 'REQUEST_DELIVERY', 'CLIENT_WANTS_UPDATE'] } }, select: { id: true } });
    afterClose.push(...(await closeTicketsByCause(tx, personal.map((t) => t.id), actor.id, side, now)));
    const line = '✓ Ticket closed by ' + by;
    await tx.workEvent.create({
      data: { projectId, itemId: cur!.latestItemId, type: 'TURN_CLEARED', actorId: actor.id, meta: { side, how, by, line }, createdAt: now },
    });
    await tx.project.update({ where: { id: projectId }, data: { workActivityAt: now } });
    await writeAudit(tx, { entity: 'PROJECT', entityId: projectId, action: 'STATUS_CHANGE', actorId: actor.id, meta: { turn: how, side } });
  });
  for (const a of later) await a.publish();
  for (const a of afterClose) await a();
  await announceWorkChange(tree, p, actor.id);
  return { turn: await turnView(actor, tree, p, now) };
};

// ADR 0103: Sent to client needs proof, a screenshot (or PDF) of the message on the marketplace, uploaded first through
// POST /files/upload-url with purpose SENT_PROOF. It is kept on the TURN_CLEARED event and opened from the message.
export const sentProofSchema = z
  .object({
    key: z.string().min(1).max(500),
    name: z.string().trim().min(1).max(200),
    contentType: z.string().max(150),
    size: z.number().int().positive().max(SENT_PROOF_MAX_BYTES),
  })
  .strict();
export type SentProof = z.infer<typeof sentProofSchema>;
const turnBodySchema = z.object({ action: z.enum(TURN_ACTIONS), proof: sentProofSchema.optional() }).strict();
const idSchema = z.string().uuid();

/** POST /work/projects/:id/turn { action } */
export const turnActionHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, NOT_FOUND);
  const body = turnBodySchema.safeParse(req.body);
  if (!body.success) throw new AppError(400, 'Pick Acknowledged, Done, Close or Sent to client');
  sendResponse(res, { statusCode: 200, success: true, message: 'Turn updated', data: await turnAction(req.actor, req.orgTree, id.data, body.data.action, new Date(), body.data.proof) });
});

// ───────────────────────── Reminders and escalations (ADR 0070 §7, §10) ─────────────────────────

const timerSelect = {
  projectId: true,
  side: true,
  since: true,
  latestItemId: true,
  remindedAt: true,
  escalatedAt: true,
  project: {
    select: {
      name: true,
      clientUserId: true,
      teamId: true,
      profileId: true,
      profile: { select: { salesTeamId: true } },
      currentOrder: { select: { assigneeId: true, deliveredByTeamId: true, opsStage: true, assignees: { orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { userId: true } } } },
      extraTeams: { select: { teamId: true } },
    },
  },
} as const satisfies Prisma.ThreadTurnSelect;
type TimerTurn = Prisma.ThreadTurnGetPayload<{ select: typeof timerSelect }>;

/**
 * The person a waiting thread belongs to now, and their Lead. Operation: the current order's assignee, else the Ops
 * Lead of the order's team. Sales: whoever holds the profile now, else every Lead of the profile's team (ADR 0099).
 * ADR 0142: an assignee from an extra team of the project (and not of the order's team) escalates to that team's Lead.
 * ADR 0155: every member of the order owns the wait; the Lead is found from the earliest member, as before.
 */
export const turnOwnersOf = async (db: Tx | typeof prisma, turns: TimerTurn[], now: Date): Promise<Map<string, { ownerIds: string[]; leadIds: string[] }>> => {
  const salesProfiles = turns.filter((t) => t.side === 'SALES' && t.project.profileId).map((t) => t.project.profileId!);
  const holds = salesProfiles.length ? await db.profileHold.findMany({ where: { profileId: { in: salesProfiles }, endedAt: null }, select: { profileId: true, userId: true } }) : [];
  const holderOf = new Map(holds.map((h) => [h.profileId, h.userId]));
  const salesTeams = turns.filter((t) => t.side === 'SALES').map((t) => t.project.profile?.salesTeamId).filter((x): x is string => !!x);
  const ops = turns.filter((t) => t.side === 'OPERATION');
  const membersOf = (t: TimerTurn): string[] => memberIdsOf(t.project.currentOrder);
  const withExtras = ops.filter((t) => membersOf(t).length && t.project.teamId && t.project.extraTeams.length);
  const unitIds = [...new Set(withExtras.flatMap((t) => [opsTeamOf({ order: t.project.currentOrder, project: t.project }), ...t.project.extraTeams.map((e) => e.teamId)]).filter((x): x is string => !!x))];
  const assigneeIds = [...new Set(withExtras.flatMap((t) => membersOf(t)))];
  const memberOf = withExtras.length ? await db.membership.findMany({ where: { userId: { in: assigneeIds }, unitId: { in: unitIds } }, select: { userId: true, unitId: true } }) : [];
  const leadTeamOf = (t: TimerTurn): string | null => {
    const main = opsTeamOf({ order: t.project.currentOrder, project: t.project });
    // ADR 0155: the same pick as the ticket owner (assigneeTeamsOf): the order's own team when any member is in it,
    // else the first extra team any member is in.
    const who = new Set(membersOf(t));
    if (!who.size || !t.project.teamId || memberOf.length === 0) return main;
    const mine = new Set(memberOf.filter((m) => who.has(m.userId)).map((m) => m.unitId));
    if (main && mine.has(main)) return main;
    return t.project.extraTeams.map((e) => e.teamId).find((id) => mine.has(id)) ?? main;
  };
  const opsTeams = ops.map(leadTeamOf).filter((x): x is string => !!x);
  const [sl, ol] = await Promise.all([salesLeadsOf(db, salesTeams), opsLeadsOf(db, opsTeams, now)]);
  const out = new Map<string, { ownerIds: string[]; leadIds: string[] }>();
  for (const t of turns) {
    if (t.side === 'SALES') {
      const team = t.project.profile?.salesTeamId ?? null;
      const leads = (team ? (sl.get(team) ?? []) : []).map((l) => l.id);
      const holder = t.project.profileId ? holderOf.get(t.project.profileId) : undefined;
      out.set(t.projectId, { ownerIds: holder ? [holder] : leads, leadIds: leads });
    } else {
      const team = leadTeamOf(t);
      const lead = team ? ol.get(team)?.id : undefined;
      const leads = lead ? [lead] : [];
      out.set(t.projectId, { ownerIds: membersOf(t).length ? membersOf(t) : leads, leadIds: leads });
    }
  }
  return out;
};

/**
 * One run of the turn timers. A step is due when the waiting period is that old (On it is gone, ADR 0073); each
 * fires once per waiting period (claimed on the row). `projectIds` limits the run (tests). Returns the steps fired.
 */
export const runTurnTimers = async (now: Date = new Date(), opts: { projectIds?: string[] } = {}): Promise<{ fired: number }> => {
  const remindBefore = new Date(now.getTime() - TURN_TIMERS.waiting.reminderHours * HOUR);
  const turns = await prisma.threadTurn.findMany({
    where: {
      side: { not: null },
      since: { lte: remindBefore },
      OR: [{ remindedAt: null }, { escalatedAt: null }],
      project: { workOpen: true },
      ...(opts.projectIds ? { projectId: { in: opts.projectIds } } : {}),
    },
    select: timerSelect,
  });
  if (turns.length === 0) return { fired: 0 };
  const owners = await turnOwnersOf(prisma, turns, now);
  // ADR 0097 §5: the receiver marked the latest message (Acknowledged, Done, Sent to client): no reminder or escalation.
  const latest = turns.map((t) => t.latestItemId).filter((x): x is string => !!x);
  const marked = new Set(
    latest.length
      ? (await prisma.workEvent.findMany({ where: { itemId: { in: latest }, type: 'TURN_CLEARED', meta: { path: ['marked'], equals: true } }, select: { itemId: true } })).map((e) => e.itemId)
      : [],
  );
  let fired = 0;
  for (const t of turns) {
    if (t.latestItemId && marked.has(t.latestItemId)) continue;
    const age = now.getTime() - t.since!.getTime();
    const who = owners.get(t.projectId) ?? { ownerIds: [], leadIds: [] };
    const steps: ('REMINDER' | 'ESCALATION')[] = [];
    if (!t.remindedAt) steps.push('REMINDER');
    if (!t.escalatedAt && age >= TURN_TIMERS.waiting.escalationHours * HOUR) steps.push('ESCALATION');
    for (const step of steps) {
      const reminder = step === 'REMINDER';
      const to = reminder || who.leadIds.length === 0 ? who.ownerIds : who.leadIds;
      // ADR 0097 §4: with nobody to tell, the step is not used up; it fires once someone can receive it.
      if (to.length === 0) continue;
      const sent = await prisma.$transaction(async (tx) => {
        const { count } = await tx.threadTurn.updateMany({
          where: { projectId: t.projectId, side: t.side, since: t.since, ...(reminder ? { remindedAt: null } : { escalatedAt: null }) },
          data: reminder ? { remindedAt: now } : { escalatedAt: now },
        });
        if (count !== 1) return null;
        const client = t.project.clientUserId;
        const hours = reminder ? TURN_TIMERS.waiting.reminderHours : TURN_TIMERS.waiting.escalationHours;
        const sideWord = t.side === 'SALES' ? 'Sales' : 'Ops';
        const text = reminder ? `${client} has waited on ${sideWord} for ${hours} h. Reply now.` : `${client} has had no answer from ${sideWord} for ${hours} h`;
        const title = reminder ? `Reminder · ${client}` : `Escalated · ${client}`;
        const type = reminder ? NOTIFICATION_TYPE.TICKET_REMINDER : NOTIFICATION_TYPE.TICKET_ESCALATED;
        return notify(
          tx,
          to,
          type,
          { projectId: t.projectId, turn: true, step, hours, text, title, projectName: t.project.name, clientName: client, time: now.toISOString() },
          { push: { userIds: to, notice: { title, body: text, tag: `turn-${t.projectId}-${step}`, url: `/my-work?project=${t.projectId}`, type } }, eventType: 'sla.alert' },
        );
      });
      if (!sent) continue;
      fired += 1;
      try {
        await sent.publish();
      } catch (err) {
        console.error('Sending the turn notice failed', t.projectId, (err as Error).message);
      }
    }
  }
  return { fired };
};
