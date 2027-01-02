import type { PrismaClient } from '../generated/prisma/client';

// Projects out of step with their orders. For each project the current order is worked out again from its orders (the
// newest open one; the stored currentOrderId is not trusted). A project is listed when that order is open and any of:
// the stored current order is another one; the project (from the KAM sheet) says Delivered or Cancelled; or the
// project is not on the current KAM tab while that order is in it. A project only ever moves to the current tab, and
// only when its current order's number is in that tab: never back to an older month.
//
// --apply changes, per project in one transaction: the current order, the status (with a KAM_STATUS line, as the sync
// writes) and the tab and row. Nothing is deleted. A project made in the portal keeps its status (ADR 0040).
//
// Usage: npm run kam:project-backfill             (dry run, the default: lists every project and what would change)
//        npm run kam:project-backfill -- --apply  (applies)

type Db = Pick<PrismaClient, 'project' | 'sheetSource' | 'kamRow'>;
type Order = { id: string; orderKey: string; orderNumber: string | null; kamStatus: string; startDate: Date | null; createdAt: Date; sourceId: string | null; sheetRow: number | null };
export type Fix = {
  projectId: string;
  clientUserId: string;
  profileName: string | null;
  team: string | null;
  order: Order;
  from: { status: string; currentOrder: string | null; tab: string | null };
  set: { currentOrderId?: string; status?: string; sourceId?: string; sheetRow?: number };
  currentTab: string;
};

const closed = (s: string) => s === 'DELIVERED' || s === 'CANCELLED';
/** The same pick as the portal (ADR 0060 §2.4): newest by start date, then by creation; the first open one. */
const currentOf = (orders: readonly Order[]): Order | null => {
  const newest = [...orders].sort((a, b) => (b.startDate?.getTime() ?? -Infinity) - (a.startDate?.getTime() ?? -Infinity) || b.createdAt.getTime() - a.createdAt.getTime());
  return newest.find((o) => !closed(o.kamStatus)) ?? newest[0] ?? null;
};

export const planBackfill = async (db: Db, normaliseOrderKey: (k: string) => string): Promise<Fix[]> => {
  const current = await db.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true, tabName: true } });
  if (!current) return [];
  const mirror = await db.kamRow.findMany({ where: { sourceId: current.id }, select: { orderKey: true, sheetRow: true }, orderBy: { sheetRow: 'asc' } });
  const rowOf = new Map<string, number>();
  for (const r of mirror) if (!rowOf.has(r.orderKey)) rowOf.set(r.orderKey, r.sheetRow);
  const projects = await db.project.findMany({
    where: { orders: { some: { kamStatus: { notIn: ['DELIVERED', 'CANCELLED'] } } } },
    select: {
      id: true, clientUserId: true, profileName: true, status: true, origin: true, sourceId: true, currentOrderId: true, notInSheetAt: true,
      source: { select: { tabName: true } },
      team: { select: { name: true } },
      currentOrder: { select: { orderNumber: true, orderKey: true } },
      orders: { select: { id: true, orderKey: true, orderNumber: true, kamStatus: true, startDate: true, createdAt: true, sourceId: true, sheetRow: true } },
    },
    orderBy: [{ clientUserId: 'asc' }, { id: 'asc' }],
  });
  const out: Fix[] = [];
  for (const p of projects) {
    const o = currentOf(p.orders);
    if (!o || closed(o.kamStatus)) continue;
    const set: Fix['set'] = {};
    if (p.currentOrderId !== o.id) set.currentOrderId = o.id;
    if (p.origin === 'KAM' && closed(p.status)) set.status = o.kamStatus;
    const row = rowOf.get(normaliseOrderKey(o.orderKey)) ?? (o.sourceId === current.id ? o.sheetRow : null);
    if (p.sourceId && row != null && (p.sourceId !== current.id || p.notInSheetAt)) Object.assign(set, { sourceId: current.id, sheetRow: row });
    if (Object.keys(set).length === 0) continue;
    out.push({
      projectId: p.id, clientUserId: p.clientUserId, profileName: p.profileName, team: p.team?.name ?? null, order: o,
      from: { status: p.status, currentOrder: p.currentOrder ? (p.currentOrder.orderNumber ?? p.currentOrder.orderKey) : null, tab: p.source?.tabName ?? null },
      set, currentTab: current.tabName,
    });
  }
  return out;
};

export const fixLine = (f: Fix): string => {
  const label = f.order.orderNumber ?? f.order.orderKey;
  const cur = f.set.currentOrderId ? `${f.from.currentOrder ?? 'none'} → ${label}` : `${label} (unchanged)`;
  const status = f.set.status ? `${f.from.status} → ${f.set.status}` : `${f.from.status} (unchanged)`;
  const tab = f.set.sourceId ? `${f.from.tab ?? 'none'} → ${f.currentTab} row ${f.set.sheetRow}` : `${f.from.tab ?? 'none'} (unchanged)`;
  return `${f.clientUserId} | ${f.profileName ?? '-'} | ${f.team ?? 'no team'} | current order ${cur} (${f.order.kamStatus}) | status ${status} | tab ${tab}`;
};

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  const { prisma } = await import('../src/lib/prisma');
  const { normaliseOrderKey } = await import('../src/modules/Sync/kam.mirror');
  try {
    const fixes = await planBackfill(prisma as unknown as PrismaClient, normaliseOrderKey);
    console.log(`Projects out of step with their open current order: ${fixes.length}`);
    console.log('client | profile | team | current order | project status | project tab');
    for (const f of fixes) console.log(fixLine(f));
    if (!apply) {
      console.log('DRY RUN: nothing was changed. Add --apply to change these projects.');
      return;
    }
    const now = new Date();
    for (const f of fixes) {
      await prisma.$transaction(async (tx) => {
        await tx.project.update({
          where: { id: f.projectId },
          data: {
            ...(f.set.currentOrderId ? { currentOrderId: f.set.currentOrderId } : {}),
            ...(f.set.status ? { status: f.set.status as 'WIP', workActivityAt: now } : {}),
            ...(f.set.sourceId ? { sourceId: f.set.sourceId, sheetRow: f.set.sheetRow, notInSheetAt: null } : {}),
          },
        });
        if (f.set.status) await tx.workEvent.create({ data: { projectId: f.projectId, type: 'KAM_STATUS', meta: { from: f.from.status, to: f.set.status }, createdAt: now } });
      });
    }
    console.log(`Applied: ${fixes.length} project(s) changed.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module)
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
