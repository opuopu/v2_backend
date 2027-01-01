import type { Prisma } from '../../../generated/prisma/client';
import { findHeaders } from '../../lib/google/headers';
import { columnName, SheetNotWritableError } from '../../lib/google/sheetsClient';
import { prisma } from '../../lib/prisma';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { teamPartOf } from './kam.row';
import { normaliseOrderKey, normaliseOrderNumber, tipMainKeyOf } from './kam.mirror';

// ADR 0151: the KAM sync fills an empty Delivered By cell with the team the portal already gave the order (for example
// an order that joined an old client's project, ADR 0150). Only in the current tab, only the Delivered By column, only
// cells that are empty, read again just before the write. The text is the sheet's own dropdown option for the team (its
// part before "|" is the team name, or a Team alias of it). No option: nothing is written and a sync issue says so.
// One batchUpdate a run. A write that fails never fails the sync: no Editor access is kept for Settings › KAM sheet,
// any other error becomes a sync issue.

export const FILL_SWITCH_KEY = 'kam.fillDeliveredBy';
export const FILL_PROBLEM_KEY = 'kam.fillDeliveredBy.problem';
export const NO_OPTION_PREFIX = 'No Delivered By option for ';
export const WRITE_FAILED_PREFIX = 'Could not fill Delivered By: ';
/** Cells written in one run at most; the rest go next run. */
const PER_RUN = 200;

export type SheetCells = {
  listOptions: (spreadsheetId: string, tabName: string, columnIndex: number) => Promise<string[]>;
  readCells: (spreadsheetId: string, tabName: string, cells: string[]) => Promise<Map<string, string>>;
  writeCells: (spreadsheetId: string, tabName: string, cells: { cell: string; value: string }[]) => Promise<void>;
};
export type WriteBackTab = {
  source: { id: string; spreadsheetId: string; tabName: string };
  rows: string[][];
  headers: { columns: { optional: { deliveredBy?: number; orderNumber?: number } } };
};
export type Filled = { sheetRow: number; orderNumber: string; text: string };
export type WriteBackResult =
  | { status: 'off' | 'nothing' }
  | { status: 'done'; filled: Filled[]; noOption: { sheetRow: number; team: string }[] }
  | { status: 'no-access'; message: string }
  | { status: 'failed'; message: string };

type Db = Pick<Prisma.TransactionClient, 'appSetting'>;

/** On unless a Super Admin turned it off. */
export const fillSwitchOn = async (db: Db = prisma): Promise<boolean> => {
  const row = await db.appSetting.findUnique({ where: { key: FILL_SWITCH_KEY }, select: { value: true } });
  return row?.value !== false;
};

export const setFillSwitch = async (on: boolean, byId: string): Promise<boolean> => {
  await prisma.appSetting.upsert({ where: { key: FILL_SWITCH_KEY }, create: { key: FILL_SWITCH_KEY, value: on, updatedById: byId }, update: { value: on, updatedById: byId } });
  return on;
};

/** The last "can't write" message, or null once a write worked. */
export const fillProblem = async (db: Db = prisma): Promise<string | null> => {
  const row = await db.appSetting.findUnique({ where: { key: FILL_PROBLEM_KEY }, select: { value: true } });
  const v = row?.value as { message?: unknown } | null | undefined;
  return typeof v?.message === 'string' ? v.message : null;
};

const setProblem = async (message: string | null) => {
  if (message === null) await prisma.appSetting.deleteMany({ where: { key: FILL_PROBLEM_KEY } });
  else await prisma.appSetting.upsert({ where: { key: FILL_PROBLEM_KEY }, create: { key: FILL_PROBLEM_KEY, value: { message } }, update: { value: { message } } });
};

/** The option whose team part names the team (or one of its Team aliases); the first one in the sheet's order. */
export const optionFor = (options: readonly string[], teamName: string, aliases: readonly string[] = []): string | null => {
  const names = new Set([normaliseAliasText(teamName), ...aliases.map((a) => normaliseAliasText(a))]);
  return options.find((o) => names.has(teamPartOf(o)) || names.has(normaliseAliasText(o))) ?? null;
};

const issue = async (sourceId: string, sheetRow: number, orderNumber: string, detail: string, row: string[]) => {
  const fields = { orderNumber, detail, rawRow: { cells: row }, resolvedAt: null };
  await prisma.syncIssue.upsert({
    where: { sourceId_sheetRow_reason: { sourceId, sheetRow, reason: 'BAD_VALUE' } },
    create: { sourceId, sheetRow, reason: 'BAD_VALUE', ...fields },
    update: fields,
  });
};

/** Closes this job's open issues for rows not named in `keep`. */
const resolveOthers = async (sourceId: string, keep: Set<number>, now: Date) => {
  const open = await prisma.syncIssue.findMany({
    where: { sourceId, reason: 'BAD_VALUE', resolvedAt: null, OR: [{ detail: { startsWith: NO_OPTION_PREFIX } }, { detail: { startsWith: WRITE_FAILED_PREFIX } }] },
    select: { id: true, sheetRow: true },
  });
  const ids = open.filter((i) => !keep.has(i.sheetRow)).map((i) => i.id);
  if (ids.length) await prisma.syncIssue.updateMany({ where: { id: { in: ids } }, data: { resolvedAt: now } });
};

/** `projectIds`: only these projects' orders (a team just given in the portal); other rows' issues are left alone. */
export const fillDeliveredBy = async (tab: WriteBackTab, cells: SheetCells, now: Date = new Date(), projectIds?: string[]): Promise<WriteBackResult> => {
  if (!(await fillSwitchOn())) return { status: 'off' };
  const { deliveredBy: col, orderNumber: numCol } = tab.headers.columns.optional;
  if (col === undefined || numCol === undefined) return { status: 'nothing' };
  const { id: sourceId, spreadsheetId, tabName } = tab.source;

  // Main orders of this tab whose project has a team (the main team when it has several).
  const orders = await prisma.order.findMany({
    where: { sourceId, sheetRow: { not: null }, project: { teamId: { not: null } }, ...(projectIds ? { projectId: { in: projectIds } } : {}) },
    select: { orderKey: true, orderNumber: true, sheetRow: true, project: { select: { teamId: true, team: { select: { name: true } } } } },
  });
  const rowOf = new Map<string, number>();
  tab.rows.forEach((r, i) => {
    const n = normaliseOrderNumber(r[numCol] ?? '');
    if (i > 0 && n && !rowOf.has(n)) rowOf.set(n, i + 1);
  });
  type Want = { sheetRow: number; cell: string; orderNumber: string; teamId: string; team: string; row: string[] };
  const wants: Want[] = [];
  const seen = new Set<number>();
  for (const o of orders) {
    const key = normaliseOrderKey(o.orderKey);
    if (key.includes('|') || tipMainKeyOf(key) || !o.project.teamId || !o.project.team) continue;
    // The stored row, or where the Order Number is now.
    const stored = o.sheetRow as number;
    const at = normaliseOrderNumber(tab.rows[stored - 1]?.[numCol] ?? '') === key ? stored : rowOf.get(key);
    if (!at || seen.has(at)) continue;
    const row = tab.rows[at - 1];
    if ((row[col] ?? '').trim() !== '') continue;
    seen.add(at);
    wants.push({ sheetRow: at, cell: `${columnName(col)}${at}`, orderNumber: o.orderNumber ?? key, teamId: o.project.teamId, team: o.project.team.name, row });
  }
  const resolve = (keep: Set<number>) => (projectIds ? Promise.resolve() : resolveOthers(sourceId, keep, now));
  if (wants.length === 0) {
    await resolve(new Set());
    return { status: 'nothing' };
  }

  let options: string[];
  try {
    options = await cells.listOptions(spreadsheetId, tabName, col);
  } catch (err) {
    return { status: 'failed', message: (err as Error).message.slice(0, 200) };
  }
  const aliases = await prisma.teamAlias.findMany({ where: { teamId: { in: [...new Set(wants.map((w) => w.teamId))] } }, select: { teamId: true, text: true } });
  const noOption: { sheetRow: number; team: string }[] = [];
  const ready: (Want & { text: string })[] = [];
  for (const w of wants) {
    const text = optionFor(options, w.team, aliases.filter((a) => a.teamId === w.teamId).map((a) => a.text));
    if (text) ready.push({ ...w, text });
    else {
      noOption.push({ sheetRow: w.sheetRow, team: w.team });
      await issue(sourceId, w.sheetRow, w.orderNumber, `${NO_OPTION_PREFIX}${w.team}`, w.row);
    }
  }
  const batch = ready.slice(0, PER_RUN);
  const openRows = new Set(noOption.map((n) => n.sheetRow));
  if (batch.length === 0) {
    await resolve(openRows);
    return { status: 'done', filled: [], noOption };
  }

  try {
    // Read again just before writing: a person may have filled the cell since the sync read the tab.
    const fresh = await cells.readCells(spreadsheetId, tabName, batch.map((b) => b.cell));
    const still = batch.filter((b) => (fresh.get(b.cell) ?? '').trim() === '');
    if (still.length) await cells.writeCells(spreadsheetId, tabName, still.map((b) => ({ cell: b.cell, value: b.text })));
    await setProblem(null);
    await resolve(openRows);
    return { status: 'done', filled: still.map((b) => ({ sheetRow: b.sheetRow, orderNumber: b.orderNumber, text: b.text })), noOption };
  } catch (err) {
    const message = (err as Error).message.slice(0, 200);
    if (err instanceof SheetNotWritableError) {
      await setProblem(message);
      return { status: 'no-access', message };
    }
    for (const b of batch) await issue(sourceId, b.sheetRow, b.orderNumber, `${WRITE_FAILED_PREFIX}${message}`, b.row);
    return { status: 'failed', message };
  }
};

/** "Filled Delivered By: row 427 → Game Rangers | Rafsan" for each write. */
export const filledLines = (filled: readonly Filled[]): string[] => filled.map((f) => `Filled Delivered By: row ${f.sheetRow} → ${f.text}`);

export type ReadTab = (spreadsheetId: string, tabName: string) => Promise<string[][]>;
export type FillRun = WriteBackResult | { status: 'skipped'; reason: string };

/** The current tab, read for the write-back when the run has none (a busy slot, a project's own sync, a team given). */
export const readTabForFill = async (readTab: ReadTab): Promise<WriteBackTab | string> => {
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true, spreadsheetId: true, tabName: true } });
  if (!source) return 'no current KAM tab';
  const rows = await readTab(source.spreadsheetId, source.tabName);
  const headers = findHeaders(rows[0] ?? []);
  if (!headers.ok) return `missing column(s): ${headers.missing.join(', ')}`;
  return { source, rows, headers };
};

/**
 * Runs the write-back and never throws: reads the tab when none is given, and says in the log what happened or why
 * it was skipped, so a run is never silent. `where` names the caller in the log line.
 */
type FillDeps = { readTab?: ReadTab; cells?: SheetCells };

export const runFill = async (where: string, given: FillDeps | (() => FillDeps), tab?: WriteBackTab | null, projectIds?: string[]): Promise<FillRun> => {
  let out: FillRun;
  try {
    // A function is resolved here, so a sheet client that cannot be loaded is a skipped run, never a thrown one.
    const deps = typeof given === 'function' ? given() : given;
    if (!deps.cells) out = { status: 'skipped', reason: 'no sheet writer' };
    else {
      const t = tab ?? (deps.readTab ? await readTabForFill(deps.readTab) : 'no sheet reader');
      out = typeof t === 'string' ? { status: 'skipped', reason: t } : await fillDeliveredBy(t, deps.cells, new Date(), projectIds);
    }
  } catch (err) {
    out = { status: 'failed', message: (err as Error).message.slice(0, 200) };
  }
  if (out.status === 'skipped') console.info(`KAM write-back (${where}) skipped: ${out.reason}`);
  else if (out.status === 'off') console.info(`KAM write-back (${where}) skipped: switched off in Settings`);
  else if (out.status === 'failed' || out.status === 'no-access') console.warn(`KAM write-back (${where}) could not fill Delivered By:`, out.message);
  else console.info(`KAM write-back (${where}): ${fillSummary(out)}`);
  return out;
};

/** "Filled Delivered By: 0", or one "row 427 → Game Rangers | Rafsan" per write. */
export const fillSummary = (r: FillRun): string => {
  if (r.status === 'done' && r.filled.length) return filledLines(r.filled).join('; ');
  if (r.status === 'done' || r.status === 'nothing') return 'Filled Delivered By: 0';
  if (r.status === 'skipped') return `Delivered By not filled: ${r.reason}`;
  if (r.status === 'off') return 'Delivered By not filled: switched off';
  return `Delivered By not filled: ${'message' in r ? r.message : r.status}`;
};
