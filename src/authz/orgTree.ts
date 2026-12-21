import { prisma } from '../lib/prisma';
import { listenOrgTree, ORG_TREE_CHANNEL } from './orgTreeSync';
import type { OrgNode, OrgTree } from './types';

// The org tree is small and read on every request, so it is kept in memory.
// Every write to org units must call invalidateOrgTree() after its transaction commits.
// ADR 0054: each API process and the worker hold a copy. A change is sent to the others with Postgres NOTIFY,
// and a copy older than ORG_TREE_MAX_AGE_MS is loaded again in case a notice was missed.

export const ORG_TREE_MAX_AGE_MS = 60_000;

let cached: OrgTree | null = null;
let cachedAt = 0;
let loading: Promise<OrgTree> | null = null;
let generation = 0;
let listening = false;

/** Drops this process's copy only (a notice from another process). */
const dropLocal = (): void => {
  generation += 1;
  cached = null;
  loading = null;
};

const load = async (): Promise<OrgTree> => {
  const rows = await prisma.orgUnit.findMany({
    select: { id: true, type: true, departmentKind: true, parentId: true, isActive: true, name: true },
  });
  return new Map<string, OrgNode>(rows.map((r) => [r.id, r]));
};

export const getOrgTree = async (): Promise<OrgTree> => {
  // Tests run in one process and keep no listening connection open.
  if (!listening && process.env.NODE_ENV !== 'test') {
    listening = true;
    listenOrgTree(dropLocal);
  }
  if (cached && Date.now() - cachedAt <= ORG_TREE_MAX_AGE_MS) return cached;
  if (!loading) {
    const startedAt = generation;
    const current: Promise<OrgTree> = load()
      .then((tree) => {
        // Do not keep a tree that was invalidated while it was loading.
        if (startedAt === generation) {
          cached = tree;
          cachedAt = Date.now();
        }
        return tree;
      })
      .finally(() => {
        if (loading === current) loading = null;
      });
    loading = current;
  }
  return loading;
};

export const invalidateOrgTree = (): void => {
  dropLocal();
  // The other processes drop theirs on the notice. A failed notice only delays them until the max age.
  try {
    Promise.resolve(prisma.$executeRawUnsafe(`SELECT pg_notify($1, '')`, ORG_TREE_CHANNEL)).catch((err: Error) =>
      console.warn('Org tree notice failed', err.message),
    );
  } catch {
    // No database client (some unit tests).
  }
};
