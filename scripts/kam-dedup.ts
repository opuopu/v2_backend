import type { PrismaClient } from '../generated/prisma/client';
import {
  applyDedup,
  loadDedupOrders,
  planDedup,
  type DedupPlan,
  type Side,
} from '../src/modules/Sync/kam.dedup';

// ADR 0143: repairs orders and projects the KAM sync made twice, and tip rows made into orders of their own.
//
// Usage: npm run kam:dedup              (dry run, the default: lists each pair and what would be kept; writes nothing)
//        npm run kam:dedup -- --apply   (merges them, one transaction each; stops on the first error)

const day = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

export const printPlan = (
  plan: DedupPlan,
  teams: ReadonlyMap<string, string>,
  print: (line: string) => void = console.log,
): void => {
  const team = (s: Side) =>
    s.teamId ? teams.get(s.teamId) ?? s.teamId : 'no team';
  const one = (s: Side) =>
    `order ${s.orderId} (${s.orderKey}, ${day(s.createdAt)}, row ${
      s.sheetRow ?? '-'
    }) in project ${s.projectId} (${day(s.projectCreatedAt)})`;
  print(`Duplicate pairs: ${plan.pairs.length}`);
  for (const p of plan.pairs) {
    print(
      `- ${p.key} [${
        p.kind === 'order' ? 'two orders, one project' : 'two projects'
      }]`,
    );
    print(`    keep:   ${one(p.keep)}`);
    print(
      `    remove: ${one(p.drop)}${
        p.kind === 'project' ? ' and move its project onto the kept one' : ''
      }`,
    );
  }
  print(`Tip orders: ${plan.tips.length}`);
  for (const t of plan.tips) {
    print(
      `- ${t.tipKey} → main ${t.mainKey} [${
        t.sameProject ? 'same project' : 'separate project'
      }] tip team: ${team(t.tip)}; main team: ${team(t.main)}; amount $${(
        Number(t.amountCents) / 100
      ).toFixed(2)}`,
    );
    print(
      `    ${t.merge ? 'merge into' : 'leave (teams differ):'} ${one(t.main)}`,
    );
    print(`    tip:    ${one(t.tip)}`);
  }
  print(
    `Order keys to normalise: ${plan.keyFixes.length}${
      plan.keyFixes.length
        ? ` (e.g. ${plan.keyFixes
            .slice(0, 5)
            .map((f) => `${f.from} → ${f.to}`)
            .join(', ')})`
        : ''
    }`,
  );
};

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  const { prisma } = await import('../src/lib/prisma');
  const db = prisma as unknown as PrismaClient;
  try {
    const plan = planDedup(await loadDedupOrders(db));
    const teamIds = [
      ...new Set(
        [...plan.tips.flatMap((t) => [t.tip.teamId, t.main.teamId])].filter(
          (x): x is string => !!x,
        ),
      ),
    ];
    const teams = new Map(
      (
        await db.orgUnit.findMany({
          where: { id: { in: teamIds } },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u.name]),
    );
    printPlan(plan, teams);
    const rows = (
      await db.kamRow.findMany({ select: { orderKey: true } })
    ).filter((r) => {
      const k = r.orderKey;
      return (
        !k.includes('|') &&
        k !== k.trim().replace(/^#+/, '').replace(/\s+/g, '').toUpperCase()
      );
    }).length;
    console.log(`kam_rows keys to normalise: ${rows}`);
    if (!apply) {
      console.log('DRY RUN: nothing was changed. Add --apply to merge.');
      return;
    }
    const out = await applyDedup(db, (line) => console.log(line));
    console.log(
      `Done: ${out.pairs} pair(s) merged, ${out.tips} tip(s) joined, ${out.keyFixes} order key(s) and ${out.kamRows} kam_rows key(s) normalised.`,
    );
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
