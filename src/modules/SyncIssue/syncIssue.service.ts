import AppError from '../../errors/AppError';
import { canRegisterSheetTab } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { OPTIONAL_HEADERS } from '../../lib/google/headers';
import { prisma } from '../../lib/prisma';
import { buildMeta, getPagination, type PaginationInput } from '../../utils/pagination';
import { loadLookups } from '../Sync/kam.create';
import { teamPartOf } from '../Sync/kam.row';
import { canManageAnyAlias } from '../TeamAlias/teamAlias.service';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';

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

/**
 * Each Delivered By text of this month's sheet that gives an order no team, once, with how many rows have it. Read from
 * the copy of the sheet (kam_rows) with the same rule as the import: a mapping, else the team name before the bar.
 */
export const listUnmappedTeams = async (actor: Actor, tree: OrgTree) => {
  requireViewer(actor, tree);
  const [rows, lookups] = await Promise.all([prisma.kamRow.findMany({ where: { source: { isCurrent: true } }, select: { values: true } }), loadLookups()]);
  const found = new Map<string, { text: string; rowCount: number }>();
  for (const r of rows) {
    const cell = (r.values as Record<string, unknown> | null)?.[OPTIONAL_HEADERS.deliveredBy];
    const text = typeof cell === 'string' ? cell.trim() : '';
    if (!text) continue;
    const key = normaliseAliasText(text);
    const team = lookups.aliases.get(key) ?? lookups.teamNames?.get(teamPartOf(text));
    if (team && team !== 'AMBIGUOUS' && team.serviceLineId) continue;
    const seen = found.get(key);
    if (seen) seen.rowCount++;
    else found.set(key, { text, rowCount: 1 });
  }
  return [...found.values()].sort((a, b) => b.rowCount - a.rowCount || a.text.localeCompare(b.text));
};
