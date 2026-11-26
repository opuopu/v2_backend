import { prisma } from '../lib/prisma';
import type { OrgNode, OrgTree } from './types';

// The org tree is small and read on every request, so it is kept in memory.
// Every write to org units must call invalidateOrgTree() after its transaction commits.

let cached: OrgTree | null = null;
let loading: Promise<OrgTree> | null = null;
let generation = 0;

const load = async (): Promise<OrgTree> => {
  const rows = await prisma.orgUnit.findMany({
    select: { id: true, type: true, departmentKind: true, parentId: true, isActive: true },
  });
  return new Map<string, OrgNode>(rows.map((r) => [r.id, r]));
};

export const getOrgTree = async (): Promise<OrgTree> => {
  if (cached) return cached;
  if (!loading) {
    const startedAt = generation;
    const current: Promise<OrgTree> = load()
      .then((tree) => {
        // Do not keep a tree that was invalidated while it was loading.
        if (startedAt === generation) cached = tree;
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
  generation += 1;
  cached = null;
  loading = null;
};
