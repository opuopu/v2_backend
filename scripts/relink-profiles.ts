import type { Prisma } from '../generated/prisma/client';
import { normaliseProfileName } from '../src/lib/profileName';

// ADR 0036: links projects whose profile exists but was not matched only because of case or spaces.
// It only ever sets a missing link; it never changes or removes an existing one.
//
// Usage: npm run relink:profiles              (dry run, the default: prints how many projects would link)
//        npm run relink:profiles -- --apply   (links them and prints the count)

type Db = Prisma.TransactionClient;

export type RelinkPlan = { links: { projectId: string; profileId: string }[]; ambiguousNames: string[] };

export const buildRelinkPlan = async (db: Db): Promise<RelinkPlan> => {
  const profiles = await db.profile.findMany({ select: { id: true, name: true } });
  const byKey = new Map<string, string | null>();
  for (const p of profiles) {
    const key = normaliseProfileName(p.name);
    byKey.set(key, byKey.has(key) ? null : p.id);
  }
  const projects = await db.project.findMany({ where: { profileId: null }, select: { id: true, profileName: true } });
  const links: RelinkPlan['links'] = [];
  const ambiguous = new Set<string>();
  for (const pr of projects) {
    const key = normaliseProfileName(pr.profileName);
    if (!byKey.has(key)) continue;
    const profileId = byKey.get(key);
    if (profileId === null || profileId === undefined) ambiguous.add(key);
    else links.push({ projectId: pr.id, profileId });
  }
  return { links, ambiguousNames: [...ambiguous] };
};

export const applyRelinkPlan = async (db: Db, plan: RelinkPlan): Promise<number> => {
  let linked = 0;
  for (const l of plan.links) {
    const res = await db.project.updateMany({ where: { id: l.projectId, profileId: null }, data: { profileId: l.profileId } });
    linked += res.count;
  }
  return linked;
};

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  const { prisma } = await import('../src/lib/prisma');
  try {
    const plan = await buildRelinkPlan(prisma as unknown as Db);
    if (plan.ambiguousNames.length > 0) {
      console.log(`Skipped ${plan.ambiguousNames.length} name(s) that match more than one profile: ${plan.ambiguousNames.join(', ')}`);
    }
    if (!apply) {
      console.log(`DRY RUN: ${plan.links.length} project(s) would be linked. Add --apply to link them.`);
      return;
    }
    const linked = await applyRelinkPlan(prisma as unknown as Db, plan);
    console.log(`Linked ${linked} project(s).`);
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
