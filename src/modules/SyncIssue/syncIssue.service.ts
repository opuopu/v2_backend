import AppError from '../../errors/AppError';
import { canRegisterSheetTab } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { buildMeta, getPagination, type PaginationInput } from '../../utils/pagination';
import { canManageAnyAlias } from '../TeamAlias/teamAlias.service';

export type SyncIssueFilter = PaginationInput & {
  resolved?: boolean;
  reason?:
    | 'DUPLICATE_ORDER_NUMBER'
    | 'UNKNOWN_TEAM'
    | 'UNKNOWN_EMPLOYEE'
    | 'MISSING_REQUIRED_VALUE'
    | 'BAD_VALUE'
    | 'MISSING_INSTRUCTION_SHEET'
    | 'BAD_AMOUNT';
  scope?: 'main' | 'other';
};

/** The three problems people act on (ADR 0020). */
export const MAIN_REASONS = ['UNKNOWN_TEAM', 'MISSING_INSTRUCTION_SHEET', 'BAD_AMOUNT'] as const;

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

/** The E.ID the sync stored with the row. Rows stored before it was kept have none until the next sync. */
const ownerIdOf = (rawRow: unknown): string => {
  if (rawRow && typeof rawRow === 'object' && !Array.isArray(rawRow)) {
    const id = (rawRow as { employeeId?: unknown }).employeeId;
    if (typeof id === 'string') return id.trim();
  }
  return '';
};

export const listSyncIssues = async (actor: Actor, tree: OrgTree, input: SyncIssueFilter) => {
  requireViewer(actor, tree);
  const { page, limit, skip, take } = getPagination(input);
  const where = {
    source: { isCurrent: true },
    resolvedAt: input.resolved ? { not: null } : null,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(!input.reason && input.scope === 'main' ? { reason: { in: [...MAIN_REASONS] } } : {}),
    ...(!input.reason && input.scope === 'other' ? { reason: { notIn: [...MAIN_REASONS] } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.syncIssue.findMany({ where, select, orderBy: [{ sheetRow: 'asc' }], skip, take }),
    prisma.syncIssue.count({ where }),
  ]);
  // The owner is the sales person named in the row's E.ID cell, matched case-insensitively. The raw cells stay on the server.
  const ids = [...new Set(rows.map((r) => ownerIdOf(r.rawRow)).filter(Boolean))];
  const people = ids.length
    ? await prisma.user.findMany({
        where: { deletedAt: null, employeeId: { in: [...ids, ...ids.map((i) => i.toLowerCase()), ...ids.map((i) => i.toUpperCase())] } },
        select: { employeeId: true, fullName: true },
      })
    : [];
  const byId = new Map(people.map((p) => [p.employeeId.trim().toLowerCase(), p.fullName]));
  const data = rows.map(({ rawRow, ...rest }) => {
    const employeeId = ownerIdOf(rawRow);
    return { ...rest, owner: employeeId ? { employeeId, fullName: byId.get(employeeId.toLowerCase()) ?? null } : null };
  });
  return { data, meta: buildMeta(page, limit, total) };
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
