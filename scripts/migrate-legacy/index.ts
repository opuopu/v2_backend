import 'dotenv/config';
import { writeFileSync } from 'fs';
import { applyPlan, formatCounts, type MigrationDb } from './apply';
import { buildPlan } from './plan';
import { readLegacy } from './reader';

// Usage: npm run migrate:people                (dry run, writes nothing)
//        npm run migrate:people -- --apply     (writes to DATABASE_URL)
// Options: --admins=viewer        import ADMIN users as Viewers, after a human decided
//          --review-file=<path>   where the ADMIN review list goes (default ./migration-admin-review.json)

const args = process.argv.slice(2);
const flag = (name: string): string | true | undefined => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.includes('=') ? hit.split('=')[1] : true;
};

async function main() {
  const url = process.env.LEGACY_MONGO_URL;
  if (!url) throw new Error('LEGACY_MONGO_URL is not set.');
  const apply = flag('apply') === true;
  const admins = flag('admins') === 'viewer' ? 'viewer' : 'review';
  const reviewFile = typeof flag('review-file') === 'string' ? (flag('review-file') as string) : './migration-admin-review.json';

  console.log(apply ? 'APPLY: rows will be written.' : 'DRY RUN: nothing will be written. Add --apply to write.');
  const data = await readLegacy(url);
  const plan = buildPlan(data, { admins });

  if (plan.adminReview.length > 0) {
    writeFileSync(reviewFile, JSON.stringify(plan.adminReview, null, 2));
    console.log(`Wrote ${plan.adminReview.length} ADMIN user(s) to ${reviewFile} for a manual decision.`);
  }
  for (const w of plan.warnings) console.log(`warning: ${w}`);

  // Imported here so a dry run against the plan alone never needs the database client loaded early.
  const { prisma } = await import('../../src/lib/prisma');
  try {
    const counts = await applyPlan(prisma as unknown as MigrationDb, plan, apply);
    console.log(formatCounts(counts));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // Only the message: an error object can carry connection strings or row data.
  console.error('Migration failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});
