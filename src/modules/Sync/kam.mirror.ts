import crypto from 'crypto';
import type { Prisma } from '../../../generated/prisma/client';
import { OPTIONAL_HEADERS, REQUIRED_HEADERS, findHeaders, type ColumnMap } from '../../lib/google/headers';
import { prisma } from '../../lib/prisma';
import { SYNC_LOCK_KEY } from './kam.sync';
import { projectKeyOf } from './project.name';
import { readDate } from './kam.values';

// ADR 0060 §3.1: kam_rows is a copy of every row of the current KAM tab. It is never a source of truth.

type Db = Prisma.TransactionClient;

/**
 * ADR 0143: an Order Number as a key: no leading #, no spaces, upper case, so "#fo1", "FO 1" and "FO1" are one order.
 * A tip suffix (_ or _<digits>) stays part of the key, so each tip row keeps its own key. The number shown keeps the
 * sheet's own spelling.
 */
export const normaliseOrderNumber = (n: string): string => n.trim().replace(/^#+/, '').replace(/\s+/g, '').toUpperCase();

/** ADR 0143: a stored order key in the same form. A fallback key (client|profile|date) stays as it is. */
export const normaliseOrderKey = (key: string): string => (key.includes('|') ? key : normaliseOrderNumber(key));

/** The part before the first _; the rest must be empty, digits, or TIP/TIPS with optional digits. */
const TIP = /^([^_|]+)_(?:\d*|TIPS?\d*)$/i;

/**
 * ADR 0143 (tip rule of 2027-01-02): a tip row is the Order Number with nothing, only digits, or TIP/TIPS (+ digits)
 * after the first _ (FO123_, FO123_5, FO123_TIP, FO123_TIPS2 → FO123). Anything else (FO123_SEO, FO123_METAADS) is a
 * normal order. Null for any other key. Takes a normalised key.
 */
export const tipMainKeyOf = (key: string): string | null => TIP.exec(key)?.[1] ?? null;

/** The order key (ADR 0060 §2.1, §2.3, ADR 0143): the normalised Order Number, or `client|profile|Incoming Date` when it is blank. */
export const orderKeyOf = (r: { orderNumber: string | null; clientUserId: string; profileName: string; orderDate: Date | string | null }): string => {
  const number = normaliseOrderNumber(r.orderNumber ?? '');
  if (number) return number;
  const date = r.orderDate instanceof Date ? r.orderDate.toISOString().slice(0, 10) : (r.orderDate ?? '').trim();
  return `${r.clientUserId.trim()}|${r.profileName.trim()}|${date}`;
};

export type MirrorRow = {
  sheetRow: number;
  orderKey: string;
  clientUserId: string;
  profileName: string;
  projectKey: string;
  values: Record<string, string>;
  fingerprint: string;
};

const fingerprintOf = (values: Record<string, string>): string =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(Object.keys(values).sort().map((k) => [k, values[k]])))
    .digest('hex');

/**
 * The column name each cell is stored under: the portal's own header name for the columns the portal reads (so a
 * header-less E. ID column comes back as "E. ID"), the sheet's header for every other headed column. A header
 * that appears twice keeps its first column, as findHeaders does.
 */
const namesOf = (headerRow: readonly unknown[], columns: ColumnMap): Map<number, string> => {
  const names = new Map<number, string>();
  const taken = new Set<string>();
  const add = (at: number, name: string) => {
    const key = name.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!key || names.has(at) || taken.has(key)) return;
    names.set(at, name);
    taken.add(key);
  };
  for (const [k, at] of Object.entries(columns.required)) add(at, REQUIRED_HEADERS[k as keyof typeof REQUIRED_HEADERS]);
  for (const [k, at] of Object.entries(columns.optional)) if (at !== undefined) add(at, OPTIONAL_HEADERS[k as keyof typeof OPTIONAL_HEADERS]);
  headerRow.forEach((cell, at) => add(at, String(cell ?? '').replace(/\s+/g, ' ').trim()));
  return names;
};

/** Every data row with a Client User ID and a Profile Name, as mirror rows. Blank and filler rows are skipped. */
export const mirrorRowsOf = (rows: string[][], columns: ColumnMap): MirrorRow[] => {
  const names = namesOf(rows[0] ?? [], columns);
  const cell = (raw: readonly string[], at: number | undefined) => (at === undefined ? '' : String(raw[at] ?? '').trim());
  const out: MirrorRow[] = [];
  rows.slice(1).forEach((raw, i) => {
    const clientUserId = cell(raw, columns.required.clientUserId);
    const profileName = cell(raw, columns.required.profileName);
    if (!clientUserId || !profileName) return;
    const values: Record<string, string> = {};
    for (const [at, name] of names) values[name] = cell(raw, at);
    const dateText = cell(raw, columns.optional.orderDate);
    out.push({
      sheetRow: i + 2,
      orderKey: orderKeyOf({ orderNumber: cell(raw, columns.optional.orderNumber) || null, clientUserId, profileName, orderDate: (dateText && readDate(dateText)) || dateText }),
      clientUserId,
      profileName,
      projectKey: projectKeyOf(clientUserId, profileName),
      values,
      fingerprint: fingerprintOf(values),
    });
  });
  return out;
};

export type MirrorResult = { inserted: number; updated: number; unchanged: number; deleted: number; skipped?: 'empty' };

/**
 * Writes the tab into kam_rows. A row whose fingerprint did not change only gets a new lastSeenAt; rows not seen
 * are deleted. An empty read deletes nothing. Call inside a transaction that holds the KAM lock.
 */
export const refreshMirror = async (db: Db, sourceId: string, rows: string[][], columns: ColumnMap, now: Date): Promise<MirrorResult> => {
  const fresh = mirrorRowsOf(rows, columns);
  if (fresh.length === 0) return { inserted: 0, updated: 0, unchanged: 0, deleted: 0, skipped: 'empty' };

  const existing = await db.kamRow.findMany({ where: { sourceId }, select: { id: true, sheetRow: true, fingerprint: true } });
  const bySheetRow = new Map(existing.map((e) => [e.sheetRow, e]));
  const toCreate: Prisma.KamRowCreateManyInput[] = [];
  const unchangedIds: string[] = [];
  let updated = 0;
  for (const r of fresh) {
    const data = { orderKey: r.orderKey, clientUserId: r.clientUserId, profileName: r.profileName, projectKey: r.projectKey, values: r.values, fingerprint: r.fingerprint, lastSeenAt: now };
    const old = bySheetRow.get(r.sheetRow);
    if (!old) toCreate.push({ sourceId, sheetRow: r.sheetRow, ...data });
    else if (old.fingerprint === r.fingerprint) unchangedIds.push(old.id);
    else {
      await db.kamRow.update({ where: { id: old.id }, data });
      updated++;
    }
  }
  if (toCreate.length > 0) await db.kamRow.createMany({ data: toCreate });
  for (let i = 0; i < unchangedIds.length; i += 5000) {
    await db.kamRow.updateMany({ where: { id: { in: unchangedIds.slice(i, i + 5000) } }, data: { lastSeenAt: now } });
  }
  const gone = await db.kamRow.deleteMany({ where: { sourceId, lastSeenAt: { lt: now } } });
  let deleted = gone.count;
  // The mirror holds the current tab only: once the current tab has been read, rows of older tabs go.
  const source = await db.sheetSource.findUnique({ where: { id: sourceId }, select: { isCurrent: true } });
  if (source?.isCurrent) deleted += (await db.kamRow.deleteMany({ where: { sourceId: { not: sourceId }, source: { isCurrent: false } } })).count;
  return { inserted: toCreate.length, updated, unchanged: unchangedIds.length, deleted };
};

/** Refresh in its own transaction under the KAM lock. A failure is logged and never stops the caller. */
export const refreshMirrorSafely = async (sourceId: string, rows: string[][], columns: ColumnMap, now: Date = new Date()): Promise<MirrorResult | null> => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
        return refreshMirror(tx, sourceId, rows, columns, now);
      },
      { timeout: 60_000, maxWait: 60_000 },
    );
  } catch (err) {
    console.error('Refreshing the KAM mirror failed', (err as Error).message);
    return null;
  }
};

export type MirrorTab = { columns: ColumnMap; rows: { raw: string[]; sheetRow: number }[] };

/** Mirror rows read back as sheet rows, so the sheet parser reads them unchanged. Null when no row matched. */
export const mirrorTabOf = (found: { sheetRow: number; values: unknown }[]): MirrorTab | null => {
  if (found.length === 0) return null;
  const header: string[] = [];
  const at = new Map<string, number>();
  for (const f of found) {
    for (const name of Object.keys(f.values as Record<string, string>)) {
      if (!at.has(name)) {
        at.set(name, header.length);
        header.push(name);
      }
    }
  }
  const headers = findHeaders(header);
  if (!headers.ok) return null;
  const rows = [...found]
    .sort((a, b) => a.sheetRow - b.sheetRow)
    .map((f) => {
      const raw = new Array<string>(header.length).fill('');
      for (const [name, value] of Object.entries(f.values as Record<string, string>)) raw[at.get(name)!] = String(value ?? '');
      return { raw, sheetRow: f.sheetRow };
    });
  return { columns: headers.columns, rows };
};
