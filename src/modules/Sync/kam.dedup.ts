import type { Prisma, PrismaClient } from '../../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';
import { syncPrimaryAssignee } from '../Work/work.assignees';
import { recomputeCurrentOrder } from '../Work/work.orderSync';
import { normaliseOrderKey, tipMainKeyOf } from './kam.mirror';

// ADR 0143: the repair of orders and projects the KAM sync made twice before the order key was normalised, and of
// tip rows (FO123_, FO123_1, FO123_Tip) that were made into orders of their own. A plan first (dry run), then one transaction per
// merge. The older order or project is kept: it has the team, the members, the tasks, the files and the messages.

type Tx = Prisma.TransactionClient;

export type DedupOrder = {
  id: string;
  projectId: string;
  orderKey: string;
  orderNumber: string | null;
  createdAt: Date;
  sheetRow: number | null;
  deliveredByTeamId: string | null;
  valueCents: bigint | null;
  projectCreatedAt: Date;
  projectKey: string;
};

export type Side = {
  orderId: string;
  projectId: string;
  orderKey: string;
  createdAt: Date;
  projectCreatedAt: Date;
  sheetRow: number | null;
  teamId: string | null;
};

/** Two orders with one normalised key. `order`: both in one project; `project`: in two projects, the newer project goes. */
export type DedupPair = {
  kind: 'order' | 'project';
  key: string;
  keep: Side;
  drop: Side;
};

/** An order whose key is a tip of another order. Merged into the main order only when the teams match (or it has none). */
export type TipMerge = {
  tipKey: string;
  mainKey: string;
  tip: Side;
  main: Side;
  amountCents: bigint;
  sameProject: boolean;
  merge: boolean;
};

/** A stored key not yet in the normalised form, with no other order of its project holding that form. */
export type KeyFix = { orderId: string; from: string; to: string };

export type DedupPlan = {
  pairs: DedupPair[];
  tips: TipMerge[];
  keyFixes: KeyFix[];
};

const side = (o: DedupOrder): Side => ({
  orderId: o.id,
  projectId: o.projectId,
  orderKey: o.orderKey,
  createdAt: o.createdAt,
  projectCreatedAt: o.projectCreatedAt,
  sheetRow: o.sheetRow,
  teamId: o.deliveredByTeamId,
});

const older = (
  a: { createdAt: Date; id?: string },
  b: { createdAt: Date; id?: string },
) =>
  a.createdAt.getTime() - b.createdAt.getTime() ||
  (a.id ?? '').localeCompare(b.id ?? '');

/** What the repair would do. No database: orders in, decisions out. Fallback keys (client|profile|date) are left alone. */
export const planDedup = (orders: readonly DedupOrder[]): DedupPlan => {
  const plan: DedupPlan = { pairs: [], tips: [], keyFixes: [] };
  const byKey = new Map<string, DedupOrder[]>();
  for (const o of orders) {
    if (o.orderKey.includes('|')) continue;
    const k = normaliseOrderKey(o.orderKey);
    byKey.set(k, [...(byKey.get(k) ?? []), o]);
  }
  // The order each key ends with, after the pairs are merged.
  const survivor = new Map<string, DedupOrder>();
  for (const [key, list] of byKey) {
    if (list.length === 1) {
      survivor.set(key, list[0]);
      continue;
    }
    // Keep the order of the oldest project; inside one project, the oldest order.
    const sorted = [...list].sort(
      (a, b) =>
        a.projectCreatedAt.getTime() - b.projectCreatedAt.getTime() ||
        older(a, b),
    );
    const keep = sorted[0];
    survivor.set(key, keep);
    for (const drop of sorted.slice(1))
      plan.pairs.push({
        kind: drop.projectId === keep.projectId ? 'order' : 'project',
        key,
        keep: side(keep),
        drop: side(drop),
      });
  }
  for (const [key, o] of survivor) {
    const mainKey = tipMainKeyOf(key);
    const main = mainKey ? survivor.get(mainKey) : undefined;
    if (mainKey && main) {
      plan.tips.push({
        tipKey: key,
        mainKey,
        tip: side(o),
        main: side(main),
        amountCents: o.valueCents ?? BigInt(0),
        sameProject: o.projectId === main.projectId,
        merge:
          o.deliveredByTeamId === null ||
          o.deliveredByTeamId === main.deliveredByTeamId,
      });
      continue;
    }
    if (
      o.orderKey !== key &&
      !orders.some((x) => x.projectId === o.projectId && x.orderKey === key)
    )
      plan.keyFixes.push({ orderId: o.id, from: o.orderKey, to: key });
  }
  plan.pairs.sort((a, b) => a.key.localeCompare(b.key));
  plan.tips.sort((a, b) => a.tipKey.localeCompare(b.tipKey));
  return plan;
};

export const loadDedupOrders = async (
  db: Pick<PrismaClient, 'order'>,
): Promise<DedupOrder[]> =>
  (
    await db.order.findMany({
      select: {
        id: true,
        projectId: true,
        orderKey: true,
        orderNumber: true,
        createdAt: true,
        sheetRow: true,
        deliveredByTeamId: true,
        valueCents: true,
        project: { select: { createdAt: true, projectKey: true } },
      },
    })
  ).map(({ project, ...o }) => ({
    ...o,
    projectCreatedAt: project.createdAt,
    projectKey: project.projectKey,
  }));

// ───────────────────────── Moving rows ─────────────────────────

// ADR 0155: the members (and the assigneeId mirror) are merged by mergeAssignees, not filled here.
const FILL_ORDER = [
  'internalDeadlineAt',
  'progress',
  'lastLogAt',
  'projectTypeId',
  'checklistConfirmedAt',
  'checklistConfirmedById',
  'instructionUrl',
  'deadlineAt',
  'startDate',
  'valueCents',
] as const;

/** Moves every row of `dropId` onto `keepId`, fills the kept order's blanks from it, and deletes it. */
export const moveOrder = async (
  tx: Tx,
  dropId: string,
  keepId: string,
): Promise<Record<string, number>> => {
  const moved: Record<string, number> = {};
  const to = { orderId: keepId };
  const where = { orderId: dropId };
  moved.workItems = (await tx.workItem.updateMany({ where, data: to })).count;
  moved.workEvents = (await tx.workEvent.updateMany({ where, data: to })).count;
  moved.meetings = (
    await tx.updateMeeting.updateMany({ where, data: to })
  ).count;
  moved.meetingTasks = (
    await tx.meetingTask.updateMany({ where, data: to })
  ).count;
  moved.tickets = (await tx.ticket.updateMany({ where, data: to })).count;
  moved.tasks = (await tx.orderTask.updateMany({ where, data: to })).count;
  moved.tips = (await tx.orderTip.updateMany({ where, data: to })).count;
  // One file per label on an order: a label the kept order has already moves under a marked name.
  const keptLabels = new Set(
    (
      await tx.orderFile.findMany({
        where: { orderId: keepId },
        select: { label: true },
      })
    ).map((f) => f.label),
  );
  moved.files = 0;
  for (const f of await tx.orderFile.findMany({
    where,
    select: { id: true, label: true },
  })) {
    let label = f.label;
    for (let n = 2; keptLabels.has(label); n++) label = `${f.label} (${n})`;
    keptLabels.add(label);
    await tx.orderFile.update({
      where: { id: f.id },
      data: { orderId: keepId, label },
    });
    moved.files++;
  }
  moved.threadTurns = (
    await tx.threadTurn.updateMany({
      where: { holdOrderId: dropId },
      data: { holdOrderId: keepId },
    })
  ).count;
  await tx.project.updateMany({
    where: { currentOrderId: dropId },
    data: { currentOrderId: null },
  });
  const [keep, drop] = await Promise.all([
    tx.order.findUniqueOrThrow({ where: { id: keepId } }),
    tx.order.findUniqueOrThrow({ where: { id: dropId } }),
  ]);
  const fill: Record<string, unknown> = {};
  for (const k of FILL_ORDER)
    if (keep[k] === null && drop[k] !== null) fill[k] = drop[k];
  moved.assignees = await mergeAssignees(tx, drop, keep);
  await tx.order.delete({ where: { id: dropId } });
  if (Object.keys(fill).length > 0)
    await tx.order.update({ where: { id: keepId }, data: fill });
  await syncPrimaryAssignee(tx, keepId);
  return moved;
};

/**
 * ADR 0155: the kept order gets every member of the dropped one it does not have yet. As before, the kept order's own
 * member stays first: a member that comes from the dropped order is placed after the kept order's members.
 */
const mergeAssignees = async (
  tx: Tx,
  drop: { id: string; assigneeId: string | null; assignedAt: Date | null },
  keep: { id: string; assigneeId: string | null; assignedAt: Date | null },
): Promise<number> => {
  const keepId = keep.id;
  // The kept order's single assignee, when it has no member row yet, stays its member.
  if (keep.assigneeId)
    await tx.orderAssignee.createMany({
      data: [{ orderId: keepId, userId: keep.assigneeId, assignedAt: keep.assignedAt ?? new Date() }],
      skipDuplicates: true,
    });
  const rows = await tx.orderAssignee.findMany({
    where: { orderId: drop.id },
    orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    select: { userId: true, assignedById: true, assignedAt: true },
  });
  // A single assignee that has no member row yet still counts.
  if (drop.assigneeId && !rows.some((r) => r.userId === drop.assigneeId))
    rows.push({ userId: drop.assigneeId, assignedById: null, assignedAt: drop.assignedAt ?? new Date() });
  if (rows.length === 0) return 0;
  const last = await tx.orderAssignee.findFirst({
    where: { orderId: keepId },
    orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
    select: { assignedAt: true },
  });
  const after = last ? last.assignedAt.getTime() + 1 : 0;
  const { count } = await tx.orderAssignee.createMany({
    data: rows.map((r, i) => ({
      orderId: keepId,
      userId: r.userId,
      assignedById: r.assignedById,
      assignedAt: new Date(Math.max(r.assignedAt.getTime(), after + i)),
    })),
    skipDuplicates: true,
  });
  return count;
};

/** Rows keyed by project and user (or team): moved unless the kept project has one for that user, else dropped. */
const moveByUser = async (
  model: {
    findMany: (a: object) => Promise<{ userId: string }[]>;
    updateMany: (a: object) => Promise<{ count: number }>;
    deleteMany: (a: object) => Promise<{ count: number }>;
  },
  dropId: string,
  keepId: string,
): Promise<number> => {
  const kept = (
    await model.findMany({
      where: { projectId: keepId },
      select: { userId: true },
    })
  ).map((r) => r.userId);
  const { count } = await model.updateMany({
    where: { projectId: dropId, userId: { notIn: kept } },
    data: { projectId: keepId },
  });
  await model.deleteMany({ where: { projectId: dropId } });
  return count;
};

/**
 * Moves everything of project `dropId` onto `keepId`: its orders (an order whose key the kept project has merges into
 * it), the thread, tickets, issues, meetings, people, mutes, reads, archives, extra teams and the chat group. Then
 * deletes it and points the kept project at its current order.
 */
export const moveProject = async (
  tx: Tx,
  dropId: string,
  keepId: string,
): Promise<Record<string, number>> => {
  const moved: Record<string, number> = { orders: 0, ordersMerged: 0 };
  const keptOrders = await tx.order.findMany({
    where: { projectId: keepId },
    select: { id: true, orderKey: true },
  });
  const keptByKey = new Map(
    keptOrders.map((o) => [normaliseOrderKey(o.orderKey), o.id]),
  );
  await tx.project.update({
    where: { id: dropId },
    data: { currentOrderId: null },
  });
  for (const o of await tx.order.findMany({
    where: { projectId: dropId },
    orderBy: { createdAt: 'asc' },
    select: { id: true, orderKey: true },
  })) {
    const k = normaliseOrderKey(o.orderKey);
    const same = keptByKey.get(k);
    if (same) {
      await moveOrder(tx, o.id, same);
      moved.ordersMerged++;
    } else {
      await tx.order.update({
        where: { id: o.id },
        data: {
          projectId: keepId,
          ...(keptOrders.some((x) => x.orderKey === o.orderKey)
            ? { orderKey: k }
            : {}),
        },
      });
      keptByKey.set(k, o.id);
      moved.orders++;
    }
  }
  const where = { projectId: dropId };
  const to = { projectId: keepId };
  moved.workItems = (await tx.workItem.updateMany({ where, data: to })).count;
  moved.workEvents = (await tx.workEvent.updateMany({ where, data: to })).count;
  moved.tickets = (await tx.ticket.updateMany({ where, data: to })).count;
  moved.issues = (await tx.issueEntry.updateMany({ where, data: to })).count;
  moved.meetings = (
    await tx.updateMeeting.updateMany({ where, data: to })
  ).count;
  moved.updateRequests = (
    await tx.updateRequest.updateMany({ where, data: to })
  ).count;
  moved.aiQuestions = (
    await tx.aiQuestion.updateMany({ where, data: to })
  ).count;
  moved.aiCalls = (await tx.aiCall.updateMany({ where, data: to })).count;
  moved.aiResults = (await tx.aiResult.updateMany({ where, data: to })).count;
  moved.notifications = (
    await tx.notification.updateMany({ where, data: to })
  ).count;
  moved.assignees = await moveByUser(
    tx.projectAssignee as never,
    dropId,
    keepId,
  );
  moved.followers = await moveByUser(
    tx.projectFollower as never,
    dropId,
    keepId,
  );
  moved.helpers = await moveByUser(tx.projectHelper as never, dropId, keepId);
  moved.mutes = await moveByUser(tx.projectMute as never, dropId, keepId);
  moved.archives = await moveByUser(tx.threadArchive as never, dropId, keepId);
  moved.reads = await moveByUser(tx.workProjectRead as never, dropId, keepId);

  const keep = await tx.project.findUniqueOrThrow({
    where: { id: keepId },
    select: { teamId: true, serviceLineId: true },
  });
  const drop = await tx.project.findUniqueOrThrow({
    where: { id: dropId },
    select: { teamId: true, serviceLineId: true },
  });
  const keptTeams = new Set([
    ...(
      await tx.projectExtraTeam.findMany({
        where: { projectId: keepId },
        select: { teamId: true },
      })
    ).map((t) => t.teamId),
    keep.teamId,
  ]);
  moved.extraTeams = (
    await tx.projectExtraTeam.updateMany({
      where: {
        projectId: dropId,
        teamId: { notIn: [...keptTeams].filter((t): t is string => !!t) },
      },
      data: to,
    })
  ).count;
  await tx.projectExtraTeam.deleteMany({ where });

  for (const one of ['threadTurn', 'testProjectLink'] as const) {
    const model = tx[one] as unknown as {
      count: (a: object) => Promise<number>;
      updateMany: (a: object) => Promise<{ count: number }>;
      deleteMany: (a: object) => Promise<unknown>;
    };
    if ((await model.count({ where: { projectId: keepId } })) === 0)
      await model.updateMany({ where, data: to });
    else await model.deleteMany({ where });
  }

  // The chat group: moved when the kept project has none; else its messages, pins and members join the kept one.
  const [keptGroup, dropGroup] = await Promise.all([
    tx.conversation.findUnique({
      where: { projectId: keepId },
      select: { id: true, lastMessageAt: true, lastMessageId: true },
    }),
    tx.conversation.findUnique({
      where: { projectId: dropId },
      select: { id: true, lastMessageAt: true, lastMessageId: true },
    }),
  ]);
  if (dropGroup && !keptGroup)
    await tx.conversation.update({
      where: { id: dropGroup.id },
      data: { projectId: keepId },
    });
  else if (dropGroup && keptGroup) {
    moved.messages = (
      await tx.message.updateMany({
        where: { conversationId: dropGroup.id },
        data: { conversationId: keptGroup.id },
      })
    ).count;
    await tx.messagePin.updateMany({
      where: { conversationId: dropGroup.id },
      data: { conversationId: keptGroup.id },
    });
    const members = (
      await tx.conversationMember.findMany({
        where: { conversationId: keptGroup.id },
        select: { userId: true },
      })
    ).map((m) => m.userId);
    await tx.conversationMember.updateMany({
      where: { conversationId: dropGroup.id, userId: { notIn: members } },
      data: { conversationId: keptGroup.id },
    });
    const later =
      (dropGroup.lastMessageAt?.getTime() ?? 0) >
      (keptGroup.lastMessageAt?.getTime() ?? 0);
    if (later)
      await tx.conversation.update({
        where: { id: keptGroup.id },
        data: {
          lastMessageAt: dropGroup.lastMessageAt,
          lastMessageId: dropGroup.lastMessageId,
        },
      });
    await tx.conversation.delete({ where: { id: dropGroup.id } });
  }

  if (!keep.teamId && drop.teamId)
    await tx.project.update({
      where: { id: keepId },
      data: {
        teamId: drop.teamId,
        serviceLineId: keep.serviceLineId ?? drop.serviceLineId,
      },
    });
  await tx.project.delete({ where: { id: dropId } });
  await recomputeCurrentOrder(tx, keepId);
  return moved;
};

// ───────────────────────── Applying ─────────────────────────

const auditPair = (
  tx: Tx,
  entity: 'ORDER' | 'PROJECT',
  keepId: string,
  meta: Record<string, unknown>,
) =>
  writeAudit(tx, {
    entity,
    entityId: keepId,
    action: 'UPDATE',
    actorId: null,
    meta: { kind: 'KAM_DEDUP_MERGE', ...meta } as Prisma.InputJsonValue,
  });

/** One pair, in the caller's transaction. */
export const applyPair = async (
  tx: Tx,
  p: DedupPair,
): Promise<Record<string, number>> => {
  if (p.kind === 'order') {
    const moved = await moveOrder(tx, p.drop.orderId, p.keep.orderId);
    await tx.order.update({
      where: { id: p.keep.orderId },
      data: { orderKey: p.key },
    });
    await recomputeCurrentOrder(tx, p.keep.projectId);
    await auditPair(tx, 'ORDER', p.keep.orderId, {
      key: p.key,
      removedOrderId: p.drop.orderId,
      removedKey: p.drop.orderKey,
      projectId: p.keep.projectId,
      moved,
    });
    return moved;
  }
  const moved = await moveProject(tx, p.drop.projectId, p.keep.projectId);
  const k = await tx.order.findUnique({
    where: { id: p.keep.orderId },
    select: { orderKey: true, projectId: true },
  });
  if (
    k &&
    k.orderKey !== p.key &&
    !(await tx.order.findFirst({
      where: { projectId: k.projectId, orderKey: p.key },
      select: { id: true },
    }))
  ) {
    await tx.order.update({
      where: { id: p.keep.orderId },
      data: { orderKey: p.key },
    });
  }
  await auditPair(tx, 'PROJECT', p.keep.projectId, {
    key: p.key,
    keptOrderId: p.keep.orderId,
    removedProjectId: p.drop.projectId,
    removedOrderId: p.drop.orderId,
    moved,
  });
  return moved;
};

/** A tip order becomes a tip of its main order: its amount joins the main order's value, its rows move, it goes. */
export const applyTip = async (
  tx: Tx,
  t: TipMerge,
): Promise<Record<string, number>> => {
  const tip = await tx.order.findUniqueOrThrow({
    where: { id: t.tip.orderId },
    select: {
      orderNumber: true,
      valueCents: true,
      sourceId: true,
      sheetRow: true,
      projectId: true,
    },
  });
  const amount = tip.valueCents ?? BigInt(0);
  await tx.orderTip.create({
    data: {
      orderId: t.main.orderId,
      tipKey: t.tipKey,
      orderNumber: tip.orderNumber ?? t.tipKey,
      amountCents: amount,
      sourceId: tip.sourceId,
      sheetRow: tip.sheetRow,
    },
  });
  // The tip's own value must not be copied as a blank fill: the main order's value grows by exactly the tip.
  const main = await tx.order.findUniqueOrThrow({
    where: { id: t.main.orderId },
    select: { valueCents: true },
  });
  await tx.order.update({
    where: { id: t.tip.orderId },
    data: { valueCents: null },
  });
  const moved = await moveOrder(tx, t.tip.orderId, t.main.orderId);
  await tx.order.update({
    where: { id: t.main.orderId },
    data: { valueCents: (main.valueCents ?? BigInt(0)) + amount },
  });
  // A project left with no order was the tip's own: everything in it joins the main order's project.
  if (
    !t.sameProject &&
    (await tx.order.count({ where: { projectId: tip.projectId } })) === 0
  ) {
    Object.assign(
      moved,
      await moveProject(tx, tip.projectId, t.main.projectId),
    );
  } else await recomputeCurrentOrder(tx, tip.projectId);
  await auditPair(tx, 'ORDER', t.main.orderId, {
    tipKey: t.tipKey,
    removedOrderId: t.tip.orderId,
    removedProjectId: t.sameProject ? null : tip.projectId,
    amountCents: amount.toString(),
    moved,
  });
  return moved;
};

export type ApplyResult = {
  pairs: number;
  tips: number;
  keyFixes: number;
  kamRows: number;
};

/**
 * Applies the plan: each pair and each matching tip in its own transaction, planned again from the database after
 * each one (a merge can change the rest). Stops on the first error. Then the remaining keys and kam_rows.orderKey
 * take the normalised form.
 */
export const applyDedup = async (
  db: PrismaClient,
  log: (line: string) => void = () => undefined,
): Promise<ApplyResult> => {
  const out: ApplyResult = { pairs: 0, tips: 0, keyFixes: 0, kamRows: 0 };
  const done = new Set<string>();
  for (;;) {
    const plan = planDedup(await loadDedupOrders(db));
    const pair = plan.pairs[0];
    const tip = pair ? undefined : plan.tips.find((t) => t.merge);
    if (!pair && !tip) break;
    const sig = pair
      ? `${pair.key} ${pair.drop.orderId}`
      : `${tip!.tipKey} ${tip!.tip.orderId}`;
    if (done.has(sig))
      throw new Error(`The merge of ${sig} did not take; stopped`);
    done.add(sig);
    await db.$transaction(
      async (tx) => (pair ? applyPair(tx, pair) : applyTip(tx, tip!)),
      { timeout: 120_000, maxWait: 60_000 },
    );
    if (pair) {
      out.pairs++;
      log(
        `merged ${pair.kind} ${pair.key}: kept ${
          pair.kind === 'order' ? pair.keep.orderId : pair.keep.projectId
        }`,
      );
    } else {
      out.tips++;
      log(`tip ${tip!.tipKey} joined ${tip!.mainKey}`);
    }
  }
  for (const f of planDedup(await loadDedupOrders(db)).keyFixes) {
    await db.order.update({
      where: { id: f.orderId },
      data: { orderKey: f.to },
    });
    out.keyFixes++;
  }
  const rows = await db.kamRow.findMany({
    select: { id: true, orderKey: true },
  });
  for (const r of rows) {
    const k = normaliseOrderKey(r.orderKey);
    if (k === r.orderKey) continue;
    await db.kamRow.update({ where: { id: r.id }, data: { orderKey: k } });
    out.kamRows++;
  }
  return out;
};
