import type { PrismaClient } from '../generated/prisma/client';

// T-293 / ADR 0060 §6.4, Q4: moves the existing project assignees onto the order model before Ops visibility changes
// (T-294). For each project, from project_assignees:
//   - one assignee: that person becomes the assignee of the project's current order;
//   - several: all become helpers of the project and the order stays unassigned for the Lead;
//   - none: nothing.
// A person who is no longer an active member of the order's team is reported and skipped. Deletes nothing:
// project_assignees rows stay. Writes no thread line, one audit row per real run with the counts. Each project is one
// transaction. Safe to run again: an order already given to that person, or an existing helper row, is left alone.
//
// Usage: npx tsx scripts/carry-over-assignees.ts --dry-run   (writes nothing, prints the counts)
//        npx tsx scripts/carry-over-assignees.ts             (carries over and prints the counts)

export const SCRIPT_NAME = 'scripts/carry-over-assignees.ts';

// Same rule as work.assign.ts (v4 UI wording 3.6), copied so this script loads no app config before dotenv.
const defaultInternalDeadline = (deadlineAt: Date | null): Date | null => (deadlineAt ? new Date(deadlineAt.getTime() - 24 * 60 * 60 * 1000) : null);

export type SkipReason = 'NO_CURRENT_ORDER' | 'NO_TEAM' | 'NOT_IN_TEAM' | 'ORDER_HAS_OTHER_ASSIGNEE';
export type Skipped = { projectId: string; userId: string; name: string; reason: SkipReason };

export type CarryOverCounts = {
  projects: number;
  withNone: number;
  withOne: number;
  withSeveral: number;
  orderAssigneesSet: number;
  orderAlreadyAssigned: number;
  helpersAdded: number;
  helpersAlready: number;
  skipped: number;
  failed: number;
};

export type CarryOverResult = {
  counts: CarryOverCounts;
  skipped: Skipped[];
  /** Ops people who are project assignees today but neither the order assignee nor a helper after the run. */
  wouldSeeFewer: { userId: string; name: string; projects: number }[];
};

export type CarryOverOptions = {
  dryRun?: boolean;
  /** Limit the run to these projects (tests). */
  projectIds?: string[];
  now?: Date;
};

export const carryOverAssignees = async (db: PrismaClient, opts: CarryOverOptions = {}): Promise<CarryOverResult> => {
  const now = opts.now ?? new Date();
  const scope = opts.projectIds ? { id: { in: opts.projectIds } } : {};
  const projects = await db.project.findMany({
    where: scope,
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      teamId: true,
      currentOrder: { select: { id: true, deliveredByTeamId: true, assigneeId: true, deadlineAt: true, internalDeadlineAt: true } },
      assignees: { orderBy: { createdAt: 'asc' }, select: { userId: true, assignedById: true, user: { select: { fullName: true } } } },
    },
  });

  // Active members of every team involved, read once.
  const teamIds = [...new Set(projects.map((p) => p.currentOrder?.deliveredByTeamId ?? p.teamId).filter((x): x is string => !!x))];
  const opsTeams = new Set(
    (await db.orgUnit.findMany({ where: { id: { in: teamIds }, type: 'TEAM' }, select: { id: true } })).map((u) => u.id),
  );
  const memberRows = teamIds.length
    ? await db.membership.findMany({ where: { unitId: { in: teamIds }, user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { unitId: true, userId: true } })
    : [];
  const members = new Set(memberRows.map((m) => `${m.unitId}:${m.userId}`));
  const existingHelpers = new Set(
    (await db.projectHelper.findMany({ where: { projectId: { in: projects.map((p) => p.id) } }, select: { projectId: true, userId: true } })).map((h) => `${h.projectId}:${h.userId}`),
  );

  const counts: CarryOverCounts = {
    projects: projects.length,
    withNone: 0,
    withOne: 0,
    withSeveral: 0,
    orderAssigneesSet: 0,
    orderAlreadyAssigned: 0,
    helpersAdded: 0,
    helpersAlready: 0,
    skipped: 0,
    failed: 0,
  };
  const skipped: Skipped[] = [];
  const losers = new Map<string, { name: string; projects: number }>();
  const lose = (userId: string, name: string) => losers.set(userId, { name, projects: (losers.get(userId)?.projects ?? 0) + 1 });

  for (const p of projects) {
    const people = p.assignees;
    if (people.length === 0) {
      counts.withNone++;
      continue;
    }
    if (people.length === 1) counts.withOne++;
    else counts.withSeveral++;

    const order = p.currentOrder;
    const teamId = order?.deliveredByTeamId ?? p.teamId;
    const skip = (a: (typeof people)[number], reason: SkipReason) => {
      skipped.push({ projectId: p.id, userId: a.userId, name: a.user.fullName, reason });
      lose(a.userId, a.user.fullName);
    };
    const inTeam = (userId: string) => !!teamId && members.has(`${teamId}:${userId}`);

    if (people.length === 1) {
      const a = people[0];
      if (!order) skip(a, 'NO_CURRENT_ORDER');
      else if (!teamId || !opsTeams.has(teamId)) skip(a, 'NO_TEAM');
      else if (!inTeam(a.userId)) skip(a, 'NOT_IN_TEAM');
      else if (order.assigneeId === a.userId) counts.orderAlreadyAssigned++;
      else if (order.assigneeId) skip(a, 'ORDER_HAS_OTHER_ASSIGNEE');
      else if (opts.dryRun) counts.orderAssigneesSet++;
      else {
        try {
          // Guarded on "still unassigned", so a Lead assigning at the same moment wins.
          const { count } = await db.order.updateMany({
            where: { id: order.id, assigneeId: null },
            data: { assigneeId: a.userId, assignedAt: now, internalDeadlineAt: order.internalDeadlineAt ?? defaultInternalDeadline(order.deadlineAt) },
          });
          if (count === 1) counts.orderAssigneesSet++;
          else skip(a, 'ORDER_HAS_OTHER_ASSIGNEE');
        } catch (err) {
          counts.failed++;
          console.error(`Project ${p.id} failed:`, (err as Error).message);
        }
      }
      continue;
    }

    // Several: every one still in the team becomes a helper; the order is not touched.
    const toAdd: { userId: string; addedById: string }[] = [];
    for (const a of people) {
      if (!teamId || !opsTeams.has(teamId)) skip(a, 'NO_TEAM');
      else if (!inTeam(a.userId)) skip(a, 'NOT_IN_TEAM');
      else if (existingHelpers.has(`${p.id}:${a.userId}`)) counts.helpersAlready++;
      else toAdd.push({ userId: a.userId, addedById: a.assignedById });
    }
    if (toAdd.length === 0) continue;
    if (opts.dryRun) {
      counts.helpersAdded += toAdd.length;
      continue;
    }
    try {
      const res = await db.projectHelper.createMany({ data: toAdd.map((h) => ({ projectId: p.id, ...h, createdAt: now })), skipDuplicates: true });
      counts.helpersAdded += res.count;
      counts.helpersAlready += toAdd.length - res.count;
    } catch (err) {
      counts.failed++;
      console.error(`Project ${p.id} failed:`, (err as Error).message);
    }
  }
  counts.skipped = skipped.length;

  if (!opts.dryRun) {
    // ADR 0060 §8: one audit row per run. Who: this script (no user). What: the counts. When: now.
    await db.auditLog.create({
      data: { entity: 'PROJECT_HELPER', entityId: 'carry-over', action: 'CREATE', actorId: null, meta: { script: SCRIPT_NAME, ...counts, scoped: !!opts.projectIds }, createdAt: now },
    });
  }

  const wouldSeeFewer = [...losers.entries()].map(([userId, v]) => ({ userId, ...v })).sort((a, b) => a.name.localeCompare(b.name));
  return { counts, skipped, wouldSeeFewer };
};

async function main() {
  await import('dotenv/config');
  const dryRun = process.argv.slice(2).includes('--dry-run');
  const { prisma } = await import('../src/lib/prisma');
  const db = prisma as unknown as PrismaClient;
  try {
    const { counts, skipped, wouldSeeFewer } = await carryOverAssignees(db, { dryRun });
    console.log(dryRun ? 'DRY RUN (nothing written):' : 'Carry-over done:', JSON.stringify(counts));
    const byReason = skipped.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.reason]: (acc[s.reason] ?? 0) + 1 }), {});
    console.log('Skipped by reason:', JSON.stringify(byReason));
    console.log('Would see fewer projects after T-294:', wouldSeeFewer.length ? wouldSeeFewer.map((w) => `${w.name} (${w.projects})`).join(', ') : 'nobody');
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
