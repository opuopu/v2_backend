import type { Prisma } from '../../../generated/prisma/client';
import { normaliseOrderNumber, tipMainKeyOf } from '../Sync/kam.mirror';
import {
  duplicateReason,
  ordersWithKeys,
  raiseDuplicateOrder,
  type OrderElsewhere,
} from './work.duplicateOrder';
import type { Group } from './work.orderSync';

// ADR 0143: tip rows. An Order Number with anything after its first _ (FO123_, FO123_1, FO123_Tip) is a client tip for FO123. When the
// main order is in the portal and the row's Delivered By is blank or names the main order's team, the row's Delivered
// Amount is added to the main order's value (one OrderTip per tip key) and nothing else is made. A different team
// means a new order for that team, as for any row. With no main order nothing is made and a sync issue is raised.

type Tx = Prisma.TransactionClient;
type Db = Pick<Tx, '$queryRaw' | 'syncIssue'>;

export const TIP_NO_MAIN = 'Tip row, main order not found';
export const tipLine = (cents: bigint) => `Tip added: ${money(cents)}`;
const money = (cents: bigint) => `$${(Number(cents) / 100).toFixed(2)}`;

/** Blank Delivered By, or the main order's own team. */
const sameTeam = (
  g: Group,
  main: Pick<OrderElsewhere, 'deliveredByTeamId'>,
): boolean =>
  !g.latest.deliveredBy?.trim() ||
  g.latest.team?.teamId === main.deliveredByTeamId;

const raiseNoMain = async (
  db: Db,
  sourceId: string,
  g: Group,
  mainKey: string,
  cells?: readonly string[],
) => {
  await db.syncIssue.upsert({
    where: {
      sourceId_sheetRow_reason: {
        sourceId,
        sheetRow: g.latestSheetRow,
        reason: 'BAD_VALUE',
      },
    },
    create: {
      sourceId,
      sheetRow: g.latestSheetRow,
      reason: 'BAD_VALUE',
      orderNumber: g.merged.latest.orderNumber ?? g.key,
      detail: `${TIP_NO_MAIN} (${mainKey})`,
      rawRow: {
        cells: [...(cells ?? [])],
        employeeId: g.latest.salesEmployeeId ?? '',
      },
    },
    update: {
      orderNumber: g.merged.latest.orderNumber ?? g.key,
      detail: `${TIP_NO_MAIN} (${mainKey})`,
    },
  });
};

export type Held = {
  group: Group;
  reason: string;
  kind: 'tip' | 'no-main' | 'duplicate';
};

/**
 * Of order groups the portal does not have yet, the ones that must not become an order: tips of a main order (the
 * sync counts them), tips with no main order and numbers another project has (both raise a sync issue).
 */
export const holdBack = async (
  db: Db,
  ctx: { sourceId: string; tabRows?: readonly string[][] },
  groups: readonly Group[],
): Promise<{ keep: Group[]; held: Held[] }> => {
  if (groups.length === 0) return { keep: [], held: [] };
  const mainKeys = groups
    .map((g) => tipMainKeyOf(g.key))
    .filter((k): k is string => !!k);
  const found = await ordersWithKeys(db, [
    ...groups.map((g) => g.key),
    ...mainKeys,
  ]);
  const keep: Group[] = [];
  const held: Held[] = [];
  for (const g of groups) {
    const cells = ctx.tabRows?.[g.latestSheetRow - 1];
    const number = g.merged.latest.orderNumber ?? g.key;
    const at = found.get(g.key);
    if (at) {
      await raiseDuplicateOrder(db, {
        sourceId: ctx.sourceId,
        sheetRow: g.latestSheetRow,
        orderNumber: number,
        at,
        cells,
        employeeId: g.latest.salesEmployeeId,
      });
      held.push({
        group: g,
        kind: 'duplicate',
        reason: duplicateReason(number, at),
      });
      continue;
    }
    const mainKey = tipMainKeyOf(g.key);
    if (!mainKey) {
      keep.push(g);
      continue;
    }
    const main = found.get(mainKey);
    if (!main) {
      await raiseNoMain(db, ctx.sourceId, g, mainKey, cells);
      held.push({
        group: g,
        kind: 'no-main',
        reason: `${TIP_NO_MAIN} (${mainKey})`,
      });
    } else if (sameTeam(g, main))
      held.push({ group: g, kind: 'tip', reason: `Tip of order #${mainKey}` });
    else keep.push(g);
  }
  return { keep, held };
};

export type TipCounts = { added: number; changed: number; removed: number };

const addToValue = async (tx: Tx, orderId: string, delta: bigint) => {
  if (delta === BigInt(0)) return;
  const o = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { valueCents: true },
  });
  await tx.order.update({
    where: { id: orderId },
    data: { valueCents: (o.valueCents ?? BigInt(0)) + delta },
  });
};

/**
 * Brings the tips of this tab in step with its tip rows: a new tip adds its amount to the main order and posts
 * "Tip added: $X" in the thread; a changed amount moves the value by the difference; a removed row (or one that now
 * names another team) takes its amount back. Tips read from other tabs are left alone. Call under the KAM lock.
 */
export const syncTips = async (
  tx: Tx,
  sourceId: string,
  groups: readonly Group[],
  now: Date,
  tabRows?: readonly string[][],
): Promise<TipCounts> => {
  const counts: TipCounts = { added: 0, changed: 0, removed: 0 };
  const tips = groups.filter((g) => tipMainKeyOf(g.key));
  const tipKeys = tips.map((g) => g.key);
  const stored = await tx.orderTip.findMany({
    // Also a former tip whose number is in this tab as a normal order now, whatever tab it was stored from.
    where: { OR: [{ tipKey: { in: [...tipKeys, ...groups.filter((g) => g.key.includes('_') && !tipMainKeyOf(g.key)).map((g) => g.key)] } }, { sourceId }] },
    select: {
      id: true,
      orderId: true,
      tipKey: true,
      amountCents: true,
      sourceId: true,
      sheetRow: true,
      order: { select: { deliveredByTeamId: true } },
    },
  });
  const byKey = new Map(stored.map((t) => [t.tipKey, t]));
  const found = tips.length
    ? await ordersWithKeys(tx, [
        ...tipKeys,
        ...tips.map((g) => tipMainKeyOf(g.key) as string),
      ])
    : new Map<string, OrderElsewhere>();
  const seen = new Set<string>();

  for (const g of tips) {
    // A tip row made into an order before ADR 0143 stays an order until the repair script merges it.
    if (found.has(g.key)) {
      seen.add(g.key);
      continue;
    }
    const amount = g.merged.valueCents ?? BigInt(0);
    const tip = byKey.get(g.key);
    if (tip) {
      if (!sameTeam(g, tip.order)) continue; // now another team's order: taken back below
      seen.add(g.key);
      if (
        tip.amountCents !== amount ||
        tip.sourceId !== sourceId ||
        tip.sheetRow !== g.latestSheetRow
      ) {
        await tx.orderTip.update({
          where: { id: tip.id },
          data: {
            amountCents: amount,
            sourceId,
            sheetRow: g.latestSheetRow,
            orderNumber: g.merged.latest.orderNumber ?? g.key,
          },
        });
        if (tip.amountCents !== amount) {
          await addToValue(tx, tip.orderId, amount - tip.amountCents);
          counts.changed++;
        }
      }
      continue;
    }
    const mainKey = tipMainKeyOf(g.key) as string;
    const main = found.get(mainKey);
    if (!main) {
      await raiseNoMain(
        tx,
        sourceId,
        g,
        mainKey,
        tabRows?.[g.latestSheetRow - 1],
      );
      continue;
    }
    if (!sameTeam(g, main)) continue; // a new order for that team (the import adds it)
    seen.add(g.key);
    const orderNumber = g.merged.latest.orderNumber ?? g.key;
    await tx.orderTip.create({
      data: {
        orderId: main.orderId,
        tipKey: g.key,
        orderNumber,
        amountCents: amount,
        sourceId,
        sheetRow: g.latestSheetRow,
      },
    });
    await addToValue(tx, main.orderId, amount);
    const line = tipLine(amount);
    await tx.workEvent.create({
      data: {
        projectId: main.projectId,
        orderId: main.orderId,
        type: 'AMOUNT_ADDED',
        actorId: null,
        meta: {
          orderId: main.orderId,
          orderNumber: mainKey,
          tip: orderNumber,
          amount: money(amount),
          line,
        },
        createdAt: now,
      },
    });
    // The row's "main order not found" issue, raised before the main order came in, is done.
    await tx.syncIssue.updateMany({
      where: {
        sourceId,
        sheetRow: g.latestSheetRow,
        reason: 'BAD_VALUE',
        resolvedAt: null,
        detail: { startsWith: TIP_NO_MAIN },
      },
      data: { resolvedAt: now },
    });
    counts.added++;
  }

  for (const t of stored) {
    if (seen.has(t.tipKey)) continue;
    // Gone from this tab, or now another team's: its amount comes off the main order. Tips of other tabs stay.
    // A tip stored before the tip rule of 2027-01-02 whose number is now a normal order (FO…_graphics) comes off its
    // main order too, whatever its tab, so its amount is not counted twice once it is its own order.
    const nowOrder = !tipMainKeyOf(t.tipKey);
    const inTab = tipKeys.includes(t.tipKey);
    if (!nowOrder && !inTab && t.sourceId !== sourceId) continue;
    await tx.orderTip.delete({ where: { id: t.id } });
    await addToValue(tx, t.orderId, -t.amountCents);
    counts.removed++;
  }
  // Rows that are normal orders under the tip rule of 2027-01-02: their "main order not found" issue is done.
  const open = await tx.syncIssue.findMany({ where: { sourceId, reason: 'BAD_VALUE', resolvedAt: null, detail: { startsWith: TIP_NO_MAIN } }, select: { id: true, orderNumber: true } });
  const notTips = open.filter((i) => !tipMainKeyOf(normaliseOrderNumber(i.orderNumber ?? ''))).map((i) => i.id);
  if (notTips.length) await tx.syncIssue.updateMany({ where: { id: { in: notTips } }, data: { resolvedAt: now } });
  return counts;
};
