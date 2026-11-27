import AppError from '../../errors/AppError';
import { canRegisterSheetTab } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { buildMeta, getPagination, type PaginationInput } from '../../utils/pagination';
import { canManageAnyAlias } from '../TeamAlias/teamAlias.service';

export type SyncIssueFilter = PaginationInput & {
  resolved?: boolean;
  reason?: 'DUPLICATE_ORDER_NUMBER' | 'UNKNOWN_TEAM' | 'UNKNOWN_EMPLOYEE' | 'MISSING_REQUIRED_VALUE' | 'BAD_VALUE';
};

// Whoever can fix a sheet problem or map a team name can see what is waiting.
const requireViewer = (actor: Actor, tree: OrgTree): void => {
  if (!canRegisterSheetTab(actor, tree) && !canManageAnyAlias(actor, tree)) {
    throw new AppError(403, 'You are not allowed to do this');
  }
};

const select = {
  id: true,
  sheetRow: true,
  orderNumber: true,
  reason: true,
  detail: true,
  rawRow: true,
  firstSeenAt: true,
  resolvedAt: true,
} as const;

export const listSyncIssues = async (actor: Actor, tree: OrgTree, input: SyncIssueFilter) => {
  requireViewer(actor, tree);
  const { page, limit, skip, take } = getPagination(input);
  const where = {
    source: { isCurrent: true },
    resolvedAt: input.resolved ? { not: null } : null,
    ...(input.reason ? { reason: input.reason } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.syncIssue.findMany({ where, select, orderBy: [{ sheetRow: 'asc' }], skip, take }),
    prisma.syncIssue.count({ where }),
  ]);
  return { data: rows, meta: buildMeta(page, limit, total) };
};

/** Each unmapped Delivered By text once, with how many rows wait on it (one mapping imports them all). */
export const listUnmappedTeams = async (actor: Actor, tree: OrgTree) => {
  requireViewer(actor, tree);
  const rows = await prisma.syncIssue.findMany({
    where: { source: { isCurrent: true }, resolvedAt: null, reason: 'UNKNOWN_TEAM' },
    select: { detail: true },
  });
  const counts = new Map<string, number>();
  for (const r of rows) {
    const text = r.detail ?? '';
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts.entries()].map(([text, rowCount]) => ({ text, rowCount })).sort((a, b) => b.rowCount - a.rowCount);
};
