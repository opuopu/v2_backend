import { betterLink } from '../../lib/webUrl';
import type { HeaderResult } from '../../lib/google/headers';
import { parseRow, type Lookups, type ParsedRow, type SyncReason } from './kam.row';
import type { ProjectStatusValue } from './kam.values';

/** What the database holds for a project key: the oldest project with that key. */
export type ExistingProject = {
  id: string;
  /** ADR 0040: a project made in the portal keeps its status; the sheet only fills blanks. */
  origin?: 'KAM' | 'PORTAL';
  projectKey: string;
  name: string;
  status: ProjectStatusValue;
  clientUserId: string;
  profileName: string;
  orderNumber: string | null;
  salesPersonId: string | null;
  salesEmployeeId: string | null;
  salesTeamText: string | null;
  orderDate: Date | null;
  profileId: string | null;
  orderLink: string | null;
  instructionUrl: string | null;
  category: string | null;
  deliveredBy: string | null;
  teamId: string | null;
  serviceLineId: string | null;
  valueCents: bigint | null;
  totalValueCents: bigint | null;
  deadlineAt: Date | null;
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

/** The fields a sheet row can fill. Only blank portal fields take them. */
export type FillFields = Partial<
  Pick<
    ParsedRow,
    | 'orderNumber'
    | 'salesPersonId'
    | 'salesEmployeeId'
    | 'salesTeamText'
    | 'orderDate'
    | 'profileId'
    | 'orderLink'
    | 'instructionUrl'
    | 'category'
    | 'deliveredBy'
    | 'valueCents'
    | 'deadlineAt'
  >
>;

export type PlannedCreate = {
  row: ParsedRow;
  sheetRow: number;
  /** Status of the key's row with the latest Incoming Date; WIP when no row has a readable one. */
  status: ProjectStatusValue;
};

export type PlannedUpdate = {
  existing: ExistingProject;
  sheetRow: number;
  /** Set only when the key's latest row says something different. */
  status: ProjectStatusValue | null;
  fill: FillFields;
  totalValueCents: bigint | null;
  team: { teamId: string; serviceLineId: string; deliveredBy: string | null } | null;
};

export type Plan = {
  creates: PlannedCreate[];
  updates: PlannedUpdate[];
  issues: PlannedIssue[];
  rowsRead: number;
};

const FILL_KEYS = [
  'orderNumber',
  'salesPersonId',
  'salesEmployeeId',
  'salesTeamText',
  'orderDate',
  'profileId',
  'orderLink',
  'instructionUrl',
  'category',
  'deliveredBy',
  'valueCents',
  'deadlineAt',
] as const;

export type KeyRow = { row: ParsedRow; sheetRow: number };

/** The first row in sheet order that has a value wins. */
const firstValue = <T>(rows: KeyRow[], pick: (r: ParsedRow) => T | null): T | null => {
  for (const { row } of rows) {
    const v = pick(row);
    if (v !== null && v !== undefined) return v;
  }
  return null;
};

/** The row an import saves: the latest one, with what it leaves blank taken from the client's other rows, as Sync from KAM does. */
export const withBlanksFilled = (latest: ParsedRow, rows: KeyRow[]): ParsedRow => {
  const out: ParsedRow = { ...latest };
  for (const k of [...FILL_KEYS, 'totalValueCents'] as const) {
    if (k === 'deliveredBy' || k === 'orderNumber') continue;
    if (out[k] === null) (out as Record<string, unknown>)[k] = firstValue(rows, (r) => r[k] as never);
  }
  return out;
};

/** Latest Incoming Date among rows with a readable status; a later sheet row wins a tie. */
export const latestStatus = (rows: KeyRow[]): ProjectStatusValue | null => {
  let best: { at: number; status: ProjectStatusValue } | null = null;
  for (const { row } of rows) {
    if (!row.status) continue;
    const at = row.orderDate ? row.orderDate.getTime() : Number.NEGATIVE_INFINITY;
    if (!best || at >= best.at) best = { at, status: row.status };
  }
  return best?.status ?? null;
};

/** ADR 0090: a project in Maintenance stays there while the sheet says Delivered; any other sheet status follows. */
export const keepsMaintenance = (current: string, sheet: string): boolean => current === 'MAINTENANCE' && sheet === 'DELIVERED';

/**
 * Decides what one run must do. No database and no clock: rows in, decisions out (ADR 0035).
 * Row 1 of the sheet is the header, so the first data row is sheet row 2.
 * With `statusFollows` false (an older tab) the status of an existing project is left alone. With `amountFollows`
 * (ADR 0083) a changed amount is copied too; otherwise the amount only fills a blank.
 */
export const planSync = (
  rows: readonly string[][],
  headers: Extract<HeaderResult, { ok: true }>,
  lookups: Lookups,
  existing: ReadonlyMap<string, ExistingProject>,
  opts: { statusFollows: boolean; amountFollows?: boolean } = { statusFollows: true },
): Plan => {
  const plan: Plan = { creates: [], updates: [], issues: [], rowsRead: 0 };
  const byKey = new Map<string, KeyRow[]>();

  rows.slice(1).forEach((raw, i) => {
    const sheetRow = i + 2;
    const result = parseRow(raw, headers.columns, lookups);
    if (result.kind === 'blank') return;
    plan.rowsRead++;
    const employeeId = (raw[headers.columns.optional.employeeId ?? -1] ?? '').trim();
    if (result.kind === 'issue') {
      plan.issues.push({ sheetRow, orderNumber: result.orderNumber, reason: result.reason, detail: result.detail, rawRow: raw, employeeId });
      return;
    }
    for (const w of result.warnings) {
      plan.issues.push({ sheetRow, orderNumber: result.row.orderNumber, reason: w.reason, detail: w.detail, rawRow: raw, employeeId });
    }
    const list = byKey.get(result.row.projectKey) ?? [];
    list.push({ row: result.row, sheetRow });
    byKey.set(result.row.projectKey, list);
  });

  for (const [key, keyRows] of byKey) {
    const latest = latestStatus(keyRows);
    const teamRow = keyRows.find((k) => k.row.team);
    const found = existing.get(key);

    if (!found) {
      // The first row in the sheet creates the project; other rows of the key add what it lacks.
      const base = keyRows[0].row;
      const merged: ParsedRow = { ...base };
      for (const k of FILL_KEYS) (merged as Record<string, unknown>)[k] = firstValue(keyRows, (r) => r[k] as never);
      merged.totalValueCents = firstValue(keyRows, (r) => r.totalValueCents);
      merged.team = teamRow?.row.team ?? null;
      if (teamRow) merged.deliveredBy = teamRow.row.deliveredBy;
      plan.creates.push({ row: merged, sheetRow: keyRows[0].sheetRow, status: latest ?? 'WIP' });
      continue;
    }

    const fill: FillFields = {};
    for (const k of FILL_KEYS) {
      if (k === 'deliveredBy') continue;
      const v = firstValue(keyRows, (r) => r[k] as never);
      if (k === 'instructionUrl' ? !betterLink(found[k], v) : found[k] !== null && found[k] !== undefined) continue;
      if (v !== null) (fill as Record<string, unknown>)[k] = v;
    }
    // ADR 0083: with amountFollows (the project's own Sync from KAM) a changed sheet amount replaces the old one.
    const sheetTotal = firstValue(keyRows, (r) => r.totalValueCents);
    const total =
      found.totalValueCents === null || (opts.amountFollows && sheetTotal !== null && sheetTotal !== found.totalValueCents) ? sheetTotal : null;
    const team =
      found.teamId === null && teamRow?.row.team
        ? { teamId: teamRow.row.team.teamId, serviceLineId: teamRow.row.team.serviceLineId, deliveredBy: teamRow.row.deliveredBy }
        : null;
    // A team is never moved, but the raw Delivered By text fills in when blank and the team is known.
    if (found.deliveredBy === null && !team) {
      const text = firstValue(keyRows, (r) => r.deliveredBy);
      if (text !== null) fill.deliveredBy = text;
    }
    const status =
      opts.statusFollows && found.origin !== 'PORTAL' && latest && latest !== found.status && !keepsMaintenance(found.status, latest) ? latest : null;
    if (status || total !== null || team || Object.keys(fill).length > 0) {
      plan.updates.push({ existing: found, sheetRow: keyRows[0].sheetRow, status, fill, totalValueCents: total, team });
    }
  }
  return plan;
};
