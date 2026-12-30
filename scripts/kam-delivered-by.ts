import type { PrismaClient } from '../generated/prisma/client';
import type { KeyRow } from '../src/modules/Sync/kam.plan';
import type { DeliveredByStep } from '../src/modules/Work/work.deliveredBy';

// Needs-a-team §C, rule 8: once after deploy, every open order with no team whose Delivered By in this month's KAM
// sheet names an Operation team gets that team, the same way as the KAM sync does it. Reads the KAM mirror (kam_rows).
//
// Usage: npm run kam:delivered-by              (dry run, the default: lists each order and the team it would get)
//        npm run kam:delivered-by -- --apply   (gives the teams, one transaction each)

type Assign = Extract<DeliveredByStep, { kind: 'assign' }>;

export const assignLines = (steps: readonly DeliveredByStep[], teams: ReadonlyMap<string, string>): string[] => {
  const assigns = steps.filter((s): s is Assign => s.kind === 'assign');
  return [
    `Open orders with no team that the sheet gives a team: ${assigns.length}`,
    ...assigns.map(
      (s) =>
        `- #${s.group.merged.latest.orderNumber ?? s.order.orderNumber ?? s.order.orderKey} · ${s.order.project.clientUserId} · sheet: "${s.group.latest.deliveredBy ?? ''}" → ${teams.get(s.team.teamId) ?? s.team.teamId}`,
    ),
  ];
};

/** The plan for the current tab (or the one named), from the mirror. Writes nothing. */
export const planFromMirror = async (db: PrismaClient, sourceId?: string): Promise<{ sourceId: string | null; steps: Assign[]; teams: Map<string, string> }> => {
  const { mirrorTabOf } = await import('../src/modules/Sync/kam.mirror');
  const { loadLookups } = await import('../src/modules/Sync/kam.create');
  const { parseRow } = await import('../src/modules/Sync/kam.row');
  const { loadDeliveredByPlan } = await import('../src/modules/Work/work.deliveredBy');
  const source = await db.sheetSource.findFirst({ where: sourceId ? { id: sourceId } : { isCurrent: true }, select: { id: true } });
  if (!source) return { sourceId: null, steps: [], teams: new Map() };
  const tab = mirrorTabOf(await db.kamRow.findMany({ where: { sourceId: source.id }, select: { sheetRow: true, values: true } }));
  if (!tab) return { sourceId: source.id, steps: [], teams: new Map() };
  const lookups = await loadLookups();
  const byKey = new Map<string, KeyRow[]>();
  for (const { raw, sheetRow } of tab.rows) {
    const parsed = parseRow(raw, tab.columns, lookups);
    if (parsed.kind === 'row') byKey.set(parsed.row.projectKey, [...(byKey.get(parsed.row.projectKey) ?? []), { row: parsed.row, sheetRow }]);
  }
  const steps = (await loadDeliveredByPlan(source.id, byKey)).filter((s): s is Assign => s.kind === 'assign');
  const ids = [...new Set(steps.map((s) => s.team.teamId))];
  const teams = new Map((ids.length ? await db.orgUnit.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]));
  return { sourceId: source.id, steps, teams };
};

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  const { prisma } = await import('../src/lib/prisma');
  const db = prisma as unknown as PrismaClient;
  try {
    const { sourceId, steps, teams } = await planFromMirror(db);
    if (!sourceId) {
      console.log('No current KAM tab.');
      return;
    }
    for (const line of assignLines(steps, teams)) console.log(line);
    if (!apply) {
      console.log('DRY RUN: nothing was changed. Add --apply to give the teams.');
      return;
    }
    const { applyDeliveredBySteps } = await import('../src/modules/Work/work.deliveredBy');
    const out = await applyDeliveredBySteps(sourceId, steps, new Date(), undefined, (line) => console.log(line));
    console.log(`Done: ${out.assigned} team(s) given, ${out.failed} failed.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
