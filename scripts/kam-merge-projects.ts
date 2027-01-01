import type { PrismaClient } from '../generated/prisma/client';

// ADR 0150: on 1 January 2027 new orders with no Delivered By team opened a second project for a client + profile that
// already had one. This repair moves each such project (no team) into the project of the same client + profile that has
// a team: orders, messages, files, tickets, issues and chat go with it (the same move as giving a team in Needs a team),
// the empty project is deleted, and an audit line says so.
//
// Usage: npm run kam:merge-projects              (dry run, the default: lists every pair and what would happen)
//        npm run kam:merge-projects -- --apply   (merges, one transaction per project)

/** Client + profile key with hidden differences removed: invisible characters, odd spaces, case. */
export const strongKey = (projectKey: string): string =>
  projectKey
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .split('|')
    .map((part) => part.replace(/\s+/g, ' ').trim().toLowerCase())
    .join('|');

type Row = { id: string; name: string; projectKey: string; teamId: string | null; teamName: string | null; serviceLineId: string | null; createdAt: Date; orders: { id: string; orderKey: string; orderNumber: string | null; createdAt: Date }[] };
export type Merge = { from: Row; into: Row; conflicts: string[] };
export type Plan = { merges: Merge[]; noHost: Row[][]; teamsOnly: Row[][]; hidden: Row[][] };

const newest = (p: Row) => Math.max(0, ...p.orders.map((o) => o.createdAt.getTime()));

/** Pairs by the strong key. A project with no team goes into the one with a team whose order is newest. */
export const planMerges = (rows: readonly Row[]): Plan => {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    if (r.projectKey.startsWith('bdt|') || !r.projectKey.includes('|')) continue;
    const k = strongKey(r.projectKey);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const plan: Plan = { merges: [], noHost: [], teamsOnly: [], hidden: [] };
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    if (new Set(g.map((r) => r.projectKey)).size > 1) plan.hidden.push(g);
    const loose = g.filter((r) => !r.teamId);
    const hosts = g.filter((r) => r.teamId).sort((a, b) => newest(b) - newest(a));
    if (loose.length === 0) {
      plan.teamsOnly.push(g);
      continue;
    }
    if (hosts.length === 0) {
      plan.noHost.push(g);
      continue;
    }
    const into = hosts[0];
    const have = new Set(into.orders.map((o) => o.orderKey));
    for (const from of loose) plan.merges.push({ from, into, conflicts: from.orders.filter((o) => have.has(o.orderKey)).map((o) => o.orderNumber ?? o.orderKey) });
  }
  return plan;
};

const label = (r: Row) => `${r.name} [${r.teamName ?? 'no team'}] created ${r.createdAt.toISOString().slice(0, 10)}, orders: ${r.orders.map((o) => o.orderNumber ?? o.orderKey).join(', ') || 'none'}`;

export const planLines = (plan: Plan): string[] => [
  `Projects to merge: ${plan.merges.length}`,
  ...plan.merges.map((m) => `- ${label(m.from)}\n    → into ${label(m.into)}${m.conflicts.length ? `\n    SKIPPED: the same order is in both (${m.conflicts.join(', ')})` : ''}`),
  `Same client + profile, no project with a team (left as they are): ${plan.noHost.length}`,
  ...plan.noHost.map((g) => `- ${g.map(label).join('\n  and ')}`),
  `Same client + profile with different teams (one thread per team, left as they are): ${plan.teamsOnly.length}`,
  ...plan.teamsOnly.map((g) => `- ${g.map(label).join('\n  and ')}`),
  `Keys that differ only by spaces, case or invisible characters: ${plan.hidden.length}`,
  ...plan.hidden.map((g) => `- ${g.map((r) => JSON.stringify(r.projectKey)).join(' vs ')}`),
];

export const loadRows = async (db: PrismaClient): Promise<Row[]> =>
  (
    await db.project.findMany({
      select: {
        id: true,
        name: true,
        projectKey: true,
        teamId: true,
        serviceLineId: true,
        createdAt: true,
        team: { select: { name: true } },
        orders: { select: { id: true, orderKey: true, orderNumber: true, createdAt: true }, orderBy: { orderKey: 'asc' } },
      },
    })
  ).map(({ team, ...r }) => ({ ...r, teamName: team?.name ?? null }));

/** Moves one project into its host, the same way as giving the team by hand; then an audit line. */
export const applyMerge = async (db: PrismaClient, m: Merge, now: Date = new Date()): Promise<void> => {
  const { getOrgTree } = await import('../src/authz/orgTree');
  const { ancestorsOf } = await import('../src/authz/rules');
  const { moveToTeam } = await import('../src/modules/Work/work.thread');
  const { writeAudit } = await import('../src/lib/audit');
  const tree = await getOrgTree();
  const teamId = m.into.teamId as string;
  const serviceLineId = m.into.serviceLineId ?? ancestorsOf(tree, teamId).find((n) => n.type === 'SERVICE_LINE')?.id;
  if (!serviceLineId) throw new Error(`No service line for team ${m.into.teamName}`);
  const team = { id: teamId, name: m.into.teamName ?? '', serviceLineId };
  const publish: (() => Promise<void>)[] = [];
  await db.$transaction(
    async (tx) => {
      // Order by order; the last one takes the whole project with it and deletes it (moveToTeam → joinThread).
      for (;;) {
        const left = await tx.project.findUnique({ where: { id: m.from.id }, select: { orders: { select: { id: true }, take: 1 } } });
        if (!left) break;
        const moved = await moveToTeam(tx, tree, { projectId: m.from.id, orderId: left.orders[0]?.id ?? null, team, actorId: null, side: null, how: 'SHEET', now });
        publish.push(moved.publish);
        if (left.orders.length === 0) break;
      }
      await writeAudit(tx, { entity: 'PROJECT', entityId: m.from.id, action: 'DELETE', actorId: null, meta: { reason: 'duplicate project merged (ADR 0150)', mergedInto: m.into.id, name: m.from.name } });
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  for (const send of publish) await send().catch((err: Error) => console.error('Notice after merge failed', err.message));
};

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  const { prisma } = await import('../src/lib/prisma');
  const db = prisma as unknown as PrismaClient;
  try {
    const plan = planMerges(await loadRows(db));
    for (const line of planLines(plan)) console.log(line);
    if (!apply) {
      console.log('DRY RUN: nothing was changed. Add --apply to merge.');
      return;
    }
    let done = 0;
    let failed = 0;
    for (const m of plan.merges) {
      if (m.conflicts.length) continue;
      try {
        await applyMerge(db, m);
        done++;
        console.log(`Merged ${m.from.name} into ${m.into.name}`);
      } catch (err) {
        failed++;
        console.error(`Could not merge ${m.from.name}: ${(err as Error).message}`);
      }
    }
    console.log(`Done: ${done} merged, ${failed} failed.`);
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
