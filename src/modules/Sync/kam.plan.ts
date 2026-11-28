import type { HeaderResult } from '../../lib/google/headers';
import { parseRow, type Lookups, type ParsedProject, type SyncReason } from './kam.row';

/** What the database already holds for an order number in this tab. */
export type ExistingProject = {
  id: string;
  rowHash: string;
  teamId: string;
  sourceId: string;
  sheetRow: number | null;
  notInSheetAt: Date | null;
};

export type PlannedIssue = {
  sheetRow: number;
  orderNumber: string | null;
  reason: SyncReason;
  detail: string | null;
  rawRow: string[];
  /** The E.ID cell: who owns the row in the sheet. Empty when the cell is empty. */
  employeeId: string;
};

export type Plan = {
  /** New or changed projects to write. */
  writes: { project: ParsedProject; sheetRow: number; existingId: string | null }[];
  /** Existing rows whose synced fields did not change: no field write, only a fresh sync time. */
  unchangedOrderNumbers: string[];
  issues: PlannedIssue[];
  /** Every order number found in the tab, valid or not. Projects not in this set are Not in sheet. */
  seenOrderNumbers: Set<string>;
  teamChanges: { projectId: string; orderNumber: string; fromTeamId: string; toTeamId: string }[];
};

/**
 * Decides what one run must do. No database and no clock: rows in, decisions out.
 * Row 1 of the sheet is the header, so the first data row is sheet row 2.
 */
export const planSync = (
  rows: readonly string[][],
  headers: Extract<HeaderResult, { ok: true }>,
  lookups: Lookups,
  existing: ReadonlyMap<string, ExistingProject>,
  sourceId: string,
): Plan => {
  const plan: Plan = { writes: [], unchangedOrderNumbers: [], issues: [], seenOrderNumbers: new Set(), teamChanges: [] };
  const firstRowOf = new Set<string>();

  rows.slice(1).forEach((raw, i) => {
    const sheetRow = i + 2;
    const result = parseRow(raw, headers.columns, lookups);
    const employeeId = (raw[headers.columns.required.employeeId] ?? '').trim();
    if (result.kind === 'blank') return;

    const orderNumber = result.kind === 'project' ? result.project.orderNumber : result.orderNumber;
    if (orderNumber) {
      plan.seenOrderNumbers.add(orderNumber);
      if (firstRowOf.has(orderNumber)) {
        plan.issues.push({ sheetRow, orderNumber, reason: 'DUPLICATE_ORDER_NUMBER', detail: orderNumber, rawRow: raw, employeeId });
        return;
      }
      firstRowOf.add(orderNumber);
    }

    if (result.kind === 'issue') {
      plan.issues.push({ sheetRow, orderNumber: result.orderNumber, reason: result.reason, detail: result.detail, rawRow: raw, employeeId });
      return;
    }

    const { project } = result;
    for (const w of result.warnings) {
      plan.issues.push({ sheetRow, orderNumber: project.orderNumber, reason: w.reason, detail: w.detail, rawRow: raw, employeeId });
    }
    const found = existing.get(project.orderNumber);
    const same =
      found &&
      found.rowHash === project.rowHash &&
      found.sourceId === sourceId &&
      found.sheetRow === sheetRow &&
      found.notInSheetAt === null;
    if (same) {
      plan.unchangedOrderNumbers.push(project.orderNumber);
      return;
    }
    if (found && found.teamId !== project.teamId) {
      plan.teamChanges.push({ projectId: found.id, orderNumber: project.orderNumber, fromTeamId: found.teamId, toTeamId: project.teamId });
    }
    plan.writes.push({ project, sheetRow, existingId: found?.id ?? null });
  });

  return plan;
};
