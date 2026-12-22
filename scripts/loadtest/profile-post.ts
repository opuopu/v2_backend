// 2026-12-22: the database work of one thread post, query by query. Local load data only (npm run seed:load).
//   npx tsx scripts/loadtest/profile-post.ts [posts=20]
import 'dotenv/config';
import pg from 'pg';
import { loadEnvironmentProblem } from './guard';

type Hit = { n: number; ms: number };
const stats = new Map<string, Hit>();
/** PROFILE_ORDER=1: every query of the run in order, to see which step makes it. */
const order: string[] = [];
let recording = false;
/** Records a query when it finishes. Pool.query (outside a transaction) and Client.query (inside one) both count. */
const wrap = (proto: { query: unknown }) => {
  const orig = proto.query as (...a: unknown[]) => unknown;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const q = args[0] as string | { text?: string };
    const text = (typeof q === 'string' ? q : (q?.text ?? '')).replace(/\s+/g, ' ').slice(0, 140);
    const t0 = performance.now();
    const r = orig.apply(this, args);
    if (recording && r && typeof (r as Promise<unknown>).then === 'function') {
      (r as Promise<unknown>).then(() => {
        if (process.env.PROFILE_ORDER) order.push(text);
        const h = stats.get(text) ?? { n: 0, ms: 0 };
        h.n += 1;
        h.ms += performance.now() - t0;
        stats.set(text, h);
      }, () => undefined);
    }
    return r;
  };
};
wrap(pg.Client.prototype as unknown as { query: unknown });
wrap(pg.Pool.prototype as unknown as { query: unknown });

async function main() {
  const problem = loadEnvironmentProblem(process.env);
  if (problem) throw new Error(problem);
  const posts = Number(process.argv[2] ?? 20);
  const { prisma } = await import('../../src/lib/prisma');
  const { getOrgTree } = await import('../../src/authz/orgTree');
  const A = await import('../../src/modules/Work/work.actions');
  const project = await prisma.project.findFirst({
    where: { team: { isTest: true, name: { startsWith: 'Load ' } } },
    // A different thread each run, so the 10-a-minute limit per person and thread is not reached.
    skip: Math.floor(Math.random() * 200),
    orderBy: { id: 'asc' },
    select: { id: true, currentOrder: { select: { assigneeId: true } }, profile: { select: { holds: { where: { endedAt: null }, select: { userId: true } } } } },
  });
  if (!project) throw new Error('No load data');
  const actorOf = async (id: string) => {
    const u = await prisma.user.findUniqueOrThrow({ where: { id }, select: { id: true, systemRole: true, accountStatus: true, memberships: { select: { unitId: true, position: true } } } });
    return { id: u.id, systemRole: u.systemRole, accountStatus: u.accountStatus, deleted: false, memberships: u.memberships, toolPermissions: [], isComplaintManager: false } as never;
  };
  const sales = await actorOf(project.profile!.holds[0].userId);
  const ops = await actorOf(project.currentOrder!.assigneeId!);
  const tree = await getOrgTree();
  await A.post(sales, tree, project.id, { kind: 'CLIENT_MESSAGE', body: 'warm up words', attachments: [] } as never);
  recording = true;
  const times: number[] = [];
  for (let i = 0; i < posts; i++) {
    const t0 = performance.now();
    const salesTurn = i % 2 === 0;
    // Two writers, so the 10-a-minute limit per person is not reached in a short run.
    await A.post(salesTurn ? sales : ops, tree, project.id, (salesTurn ? { kind: 'CLIENT_MESSAGE', body: `profile words ${i}`, attachments: [] } : { kind: 'WORK_UPDATE', body: `profile words ${i}`, attachments: [], readyToShare: false }) as never);
    times.push(performance.now() - t0);
  }
  recording = false;
  await new Promise((r) => setTimeout(r, 300));
  const all = [...stats.entries()].sort((a, b) => b[1].ms - a[1].ms);
  const total = all.reduce((s, [, h]) => s + h.n, 0);
  const totalMs = all.reduce((s, [, h]) => s + h.ms, 0);
  times.sort((a, b) => a - b);
  console.log(`posts ${posts}, queries per post ${(total / posts).toFixed(1)}, DB ms per post ${(totalMs / posts).toFixed(1)}, post ms p50 ${times[posts >> 1].toFixed(0)}`);
  if (process.env.PROFILE_ORDER) order.forEach((q, i) => console.log(`${String(i + 1).padStart(3)} ${q}`));
  for (const [q, h] of all.slice(0, 25)) console.log(`${(h.n / posts).toFixed(1).padStart(5)}x ${(h.ms / posts).toFixed(2).padStart(7)} ms  ${q}`);
  await prisma.$disconnect();
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
