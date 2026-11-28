import crypto from 'crypto';
import type { ColumnMap } from '../../lib/google/headers';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { readCents, readDate, readDhakaDateTime, readStatus, type ProjectStatusValue } from './kam.values';

export type SyncReason =
  | 'DUPLICATE_ORDER_NUMBER'
  | 'UNKNOWN_TEAM'
  | 'UNKNOWN_EMPLOYEE'
  | 'MISSING_REQUIRED_VALUE'
  | 'BAD_VALUE'
  | 'MISSING_INSTRUCTION_SHEET'
  | 'BAD_AMOUNT';

/** What the database lookups give the parser, already loaded for the whole run. */
export type Lookups = {
  /** lower-case employeeId to user id */
  employees: ReadonlyMap<string, string>;
  /** trimmed lower-case Delivered By text to team */
  aliases: ReadonlyMap<string, { teamId: string; serviceLineId: string | null }>;
  /**
   * Normalised team name to team, used when a Delivered By text has no mapping. A name used by more than
   * one active team is `AMBIGUOUS` and never matches.
   */
  teamNames?: ReadonlyMap<string, { teamId: string; serviceLineId: string | null } | 'AMBIGUOUS'>;
  /** profile name to profile id */
  profiles: ReadonlyMap<string, string>;
};

/** The team part of a Delivered By text such as `FSD Team 4 | Rifat`: what stands before the first bar. */
export const teamPartOf = (deliveredBy: string): string => normaliseAliasText(deliveredBy.split('|')[0] ?? '');

export type ParsedProject = {
  orderNumber: string;
  salesPersonId: string | null;
  /** The E. ID cell as written; kept even when it is not a portal user. */
  salesEmployeeId: string | null;
  salesTeamText: string | null;
  orderDate: Date;
  profileName: string;
  profileId: string | null;
  clientUserId: string;
  orderLink: string | null;
  instructionUrl: string | null;
  category: string | null;
  deliveredBy: string;
  teamId: string;
  serviceLineId: string;
  status: ProjectStatusValue;
  valueCents: bigint | null;
  deadlineAt: Date | null;
  rowHash: string;
};

export type RowResult =
  | { kind: 'blank' }
  | { kind: 'issue'; orderNumber: string | null; reason: SyncReason; detail: string | null }
  /** `warnings` flag a problem in a row that still imports (ADR 0020). */
  | { kind: 'project'; project: ParsedProject; warnings: { reason: SyncReason; detail: string }[] };

const cell = (row: readonly string[], at: number | undefined): string => (at === undefined ? '' : (row[at] ?? '').trim());
const orNull = (text: string): string | null => (text === '' ? null : text);

const bad = (orderNumber: string, reason: SyncReason, detail: string): RowResult => ({
  kind: 'issue',
  orderNumber,
  reason,
  detail,
});

// A hash of every synced field, so an unchanged row costs no write.
const hashOf = (project: Omit<ParsedProject, 'rowHash'>): string =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify(project, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)),
    )
    .digest('hex');

/** Validates in the order the spec lists; the first failure wins. Duplicates are the caller's job. */
export const parseRow = (row: readonly string[], columns: ColumnMap, lookups: Lookups): RowResult => {
  if (row.every((c) => String(c ?? '').trim() === '')) return { kind: 'blank' };

  const r = columns.required;
  const o = columns.optional;
  const orderNumber = cell(row, r.orderNumber);
  if (!orderNumber) {
    // Sheets keep formula rows (amounts, percentages) below the real data. A row where every column the
    // portal needs is empty is filler, not a mistake. A row with some of them filled is a real problem.
    const needed = Object.values(r).some((at) => cell(row, at) !== '');
    return needed
      ? { kind: 'issue', orderNumber: null, reason: 'MISSING_REQUIRED_VALUE', detail: 'Order Number' }
      : { kind: 'blank' };
  }

  const employeeId = cell(row, r.employeeId);
  const deliveredBy = cell(row, r.deliveredBy);
  const statusText = cell(row, r.status);
  const dateText = cell(row, r.orderDate);
  const profileName = cell(row, r.profileName);
  const clientUserId = cell(row, r.clientUserId);

  const required: [string, string][] = [
    ['Delivered By', deliveredBy],
    ['Order status', statusText],
    ['Incoming Date', dateText],
    ['Profile Name', profileName],
    ['Client User ID', clientUserId],
  ];
  const missing = required.filter(([, value]) => value === '').map(([name]) => name);
  if (missing.length > 0) return bad(orderNumber, 'MISSING_REQUIRED_VALUE', missing.join(', '));

  // ADR 0019: the E. ID names the seller when it is a portal user. An empty or unknown ID does not stop the order.
  const salesPersonId = employeeId ? (lookups.employees.get(employeeId.toLowerCase()) ?? null) : null;

  // An explicit mapping wins. Without one, the team part before the bar is matched to a team name.
  let alias = lookups.aliases.get(normaliseAliasText(deliveredBy));
  if (!alias) {
    const byName = lookups.teamNames?.get(teamPartOf(deliveredBy));
    if (byName === 'AMBIGUOUS') return bad(orderNumber, 'UNKNOWN_TEAM', `${deliveredBy} (more than one team has this name; map the text)`);
    alias = byName;
  }
  if (!alias) return bad(orderNumber, 'UNKNOWN_TEAM', deliveredBy);
  if (!alias.serviceLineId) return bad(orderNumber, 'UNKNOWN_TEAM', `${deliveredBy} (the team has no service line)`);

  const status = readStatus(statusText);
  if (!status) return bad(orderNumber, 'BAD_VALUE', `Order status: ${statusText}`);
  const orderDate = readDate(dateText);
  if (!orderDate) return bad(orderNumber, 'BAD_VALUE', `Incoming Date: ${dateText}`);

  // The amount and the instruction sheet flag the row but never stop it (ADR 0020). Only a column the sheet has is checked.
  const warnings: { reason: SyncReason; detail: string }[] = [];
  const valueText = cell(row, o.value);
  const valueCents = valueText === '' ? null : readCents(valueText);
  if (o.value !== undefined && valueText === '') warnings.push({ reason: 'BAD_AMOUNT', detail: 'Delivered Amount is empty' });
  if (valueText !== '' && valueCents === null) warnings.push({ reason: 'BAD_AMOUNT', detail: `Delivered Amount: ${valueText}` });
  if (o.instructionUrl !== undefined && cell(row, o.instructionUrl) === '') {
    warnings.push({ reason: 'MISSING_INSTRUCTION_SHEET', detail: 'Instruction Sheet is empty' });
  }

  const deadlineText = cell(row, o.deadline);
  const deadlineAt = deadlineText === '' ? null : readDhakaDateTime(deadlineText);
  if (deadlineText !== '' && deadlineAt === null) return bad(orderNumber, 'BAD_VALUE', `Deli_Last_Time: ${deadlineText}`);

  const fields: Omit<ParsedProject, 'rowHash'> = {
    orderNumber,
    salesPersonId,
    salesEmployeeId: orNull(employeeId),
    salesTeamText: orNull(cell(row, o.salesTeam)),
    orderDate,
    profileName,
    profileId: lookups.profiles.get(profileName) ?? null,
    clientUserId,
    orderLink: orNull(cell(row, o.orderLink)),
    instructionUrl: orNull(cell(row, o.instructionUrl)),
    category: orNull(cell(row, o.category)),
    deliveredBy,
    teamId: alias.teamId,
    serviceLineId: alias.serviceLineId,
    status,
    valueCents,
    deadlineAt,
  };
  return { kind: 'project', project: { ...fields, rowHash: hashOf(fields) }, warnings };
};
