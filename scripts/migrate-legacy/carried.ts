import 'dotenv/config';
import { writeFileSync } from 'fs';
import { applyCarriedPlan, formatCarriedCounts, type CarriedDb } from './carried-apply';
import { buildCarriedPlan } from './carried-plan';
import { readCarried } from './carried-reader';

// Usage: npm run migrate:data                (dry run, writes nothing)
//        npm run migrate:data -- --apply     (writes to DATABASE_URL)
// Option: --edgestore-file=<path>   where the EdgeStore URL report goes (default ./migration-edgestore-urls.json)
// Run "npm run migrate:people -- --apply" first: this part links to the people, units and profiles it created.

const args = process.argv.slice(2);
const flag = (name: string): string | true | undefined => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.includes('=') ? hit.split('=')[1] : true;
};

async function main() {
  const url = process.env.LEGACY_MONGO_URL;
  if (!url) throw new Error('LEGACY_MONGO_URL is not set.');
  const apply = flag('apply') === true;
  const reportFile = typeof flag('edgestore-file') === 'string' ? (flag('edgestore-file') as string) : './migration-edgestore-urls.json';

  console.log(apply ? 'APPLY: rows will be written.' : 'DRY RUN: nothing will be written. Add --apply to write.');
  const plan = buildCarriedPlan(await readCarried(url));

  // The report is written on a dry run too, so the list can be read before anything moves.
  writeFileSync(reportFile, JSON.stringify(plan.edgeStore, null, 2));
  console.log(`Wrote ${plan.edgeStore.length} EdgeStore file URL(s) to ${reportFile}. Moving them to S3 is a separate job.`);
  for (const w of plan.warnings) console.log(`warning: ${w}`);

  const { prisma } = await import('../../src/lib/prisma');
  try {
    const { counts, notes } = await applyCarriedPlan(prisma as unknown as CarriedDb, plan, apply);
    for (const n of [...new Set(notes)]) console.log(`note: ${n}`);
    console.log(formatCarriedCounts(counts));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // Only the message: an error object can carry connection strings or row data.
  console.error('Migration failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});
