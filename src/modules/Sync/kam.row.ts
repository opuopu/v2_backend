import crypto from 'crypto';
import type { ColumnMap } from '../../lib/google/headers';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { projectKeyOf } from './project.name';
import { normaliseProfileName } from '../../lib/profileName';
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
  /** normalised profile name (normaliseProfileName) to profile id */
  profiles: ReadonlyMap<string, string>;
};

/** The team part of a Delivered By text such as `FSD Team 4 | Rifat`: what stands before the first bar. */
export const teamPartOf = (deliveredBy: string): string => normaliseAliasText(deliveredBy.split('|')[0] ?? '');

/** One sheet row, read. Every field except the key parts may be empty (ADR 0035). */
export type ParsedRow = {
  projectKey: string;
  clientUserId: string;
  profileName: string;
  orderNumber: string | null;
  salesPersonId: string | null;
  /** The E. ID cell as written; kept even when it is not a portal user. */
  salesEmployeeId: string | null;
  salesTeamText: string | null;
  orderDate: Date | null;
  profileId: string | null;
  orderLink: string | null;
  instructionUrl: string | null;
  category: string | null;
  deliveredBy: string | null;
  team: { teamId: string; serviceLineId: string } | null;
  /** null when the cell is empty or unreadable */
  status: ProjectStatusValue | null;
  valueCents: bigint | null;
  totalValueCents: bigint | null;
  deadlineAt: Date | null;
};

export type RowResult =
  | { kind: 'blank' }
  | { kind: 'issue'; orderNumber: string | null; reason: SyncReason; detail: string | null }
  /** `warnings` flag a problem in a row that still imports (ADR 0020). */
  | { kind: 'row'; row: ParsedRow; warnings: { reason: SyncReason; detail: string }[] };

const cell = (row: readonly string[], at: number | undefined): string => (at === undefined ? '' : (row[at] ?? '').trim());
const orNull = (text: string): string | null => (text === '' ? null : text);

/** A hash of the fields the project was created from. Written once, at creation. */
export const hashOfRow = (row: ParsedRow): string =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(row, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)))
    .digest('hex');

export const parseRow = (row: readonly string[], columns: ColumnMap, lookups: Lookups): RowResult => {
  if (row.every((c) => String(c ?? '').trim() === '')) return { kind: 'blank' };

  const r = columns.required;
  const o = columns.optional;
  const clientUserId = cell(row, r.clientUserId);
  const profileName = cell(row, r.profileName);
  const orderNumber = orNull(cell(row, o.orderNumber));

  if (!clientUserId || !profileName) {
    // Sheets keep formula rows (amounts, percentages) below the real data. A row where every column the
    // portal reads is empty is filler, not a mistake. A row with some of them filled is a real problem.
    const others = [o.orderNumber, o.employeeId, o.deliveredBy, o.status, o.orderDate];
    const filled = clientUserId !== '' || profileName !== '' || others.some((at) => cell(row, at) !== '');
    if (!filled) return { kind: 'blank' };
    const missing = [!clientUserId ? 'Client User ID' : '', !profileName ? 'Profile Name' : ''].filter(Boolean);
    return { kind: 'issue', orderNumber, reason: 'MISSING_REQUIRED_VALUE', detail: missing.join(', ') };
  }

  const warnings: { reason: SyncReason; detail: string }[] = [];
  const employeeId = cell(row, o.employeeId);
  // ADR 0019: the E. ID names the seller when it is a portal user. An empty or unknown ID does not stop the row.
  const salesPersonId = employeeId ? (lookups.employees.get(employeeId.toLowerCase()) ?? null) : null;

  // ADR 0035: Delivered By that is empty or matches no team still creates the project, with no team.
  const deliveredBy = cell(row, o.deliveredBy);
  let team: ParsedRow['team'] = null;
  if (deliveredBy) {
    // An explicit mapping wins. Without one, the team part before the bar is matched to a team name.
    let alias = lookups.aliases.get(normaliseAliasText(deliveredBy));
    let ambiguous = false;
    if (!alias) {
      const byName = lookups.teamNames?.get(teamPartOf(deliveredBy));
      if (byName === 'AMBIGUOUS') ambiguous = true;
      else alias = byName;
    }
    if (ambiguous) {
      warnings.push({ reason: 'UNKNOWN_TEAM', detail: `${deliveredBy} (more than one team has this name; map the text)` });
    } else if (!alias) {
      warnings.push({ reason: 'UNKNOWN_TEAM', detail: deliveredBy });
    } else if (!alias.serviceLineId) {
      warnings.push({ reason: 'UNKNOWN_TEAM', detail: `${deliveredBy} (the team has no service line)` });
    } else {
      team = { teamId: alias.teamId, serviceLineId: alias.serviceLineId };
    }
  }

  const statusText = cell(row, o.status);
  const status = statusText ? readStatus(statusText) : null;
  if (statusText && !status) warnings.push({ reason: 'BAD_VALUE', detail: `Order status: ${statusText}` });
  const dateText = cell(row, o.orderDate);
  const orderDate = dateText ? readDate(dateText) : null;
  if (dateText && !orderDate) warnings.push({ reason: 'BAD_VALUE', detail: `Incoming Date: ${dateText}` });

  const valueText = cell(row, o.value);
  const valueCents = valueText === '' ? null : readCents(valueText);
  if (o.value !== undefined && valueText === '') warnings.push({ reason: 'BAD_AMOUNT', detail: 'Delivered Amount is empty' });
  if (valueText !== '' && valueCents === null) warnings.push({ reason: 'BAD_AMOUNT', detail: `Delivered Amount: ${valueText}` });
  const totalText = cell(row, o.totalValue);
  const totalValueCents = totalText === '' ? null : readCents(totalText);
  if (totalText !== '' && totalValueCents === null) warnings.push({ reason: 'BAD_AMOUNT', detail: `Total Project Value: ${totalText}` });
  if (o.instructionUrl !== undefined && cell(row, o.instructionUrl) === '') {
    warnings.push({ reason: 'MISSING_INSTRUCTION_SHEET', detail: 'Instruction Sheet is empty' });
  }

  const deadlineText = cell(row, o.deadline);
  const deadlineAt = deadlineText === '' ? null : readDhakaDateTime(deadlineText);
  if (deadlineText !== '' && deadlineAt === null) warnings.push({ reason: 'BAD_VALUE', detail: `Deli_Last_Time: ${deadlineText}` });

  return {
    kind: 'row',
    warnings,
    row: {
      projectKey: projectKeyOf(clientUserId, profileName),
      clientUserId,
      profileName,
      orderNumber,
      salesPersonId,
      salesEmployeeId: orNull(employeeId),
      salesTeamText: orNull(cell(row, o.salesTeam)),
      orderDate,
      profileId: lookups.profiles.get(normaliseProfileName(profileName)) ?? null,
      orderLink: orNull(cell(row, o.orderLink)),
      instructionUrl: orNull(cell(row, o.instructionUrl)),
      category: orNull(cell(row, o.category)),
      deliveredBy: orNull(deliveredBy),
      team,
      status,
      valueCents,
      totalValueCents,
      deadlineAt,
    },
  };
};
