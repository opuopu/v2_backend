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
/** Why an order of the tab was not written: one line each in the log. */
export type Skipped = { orderNumber: string; why: 'cell not empty' | 'row not found' | 'no team' | 'tip row' };
export type WriteBackResult =
  | { status: 'off' }
  | { status: 'nothing'; reason: string; skipped?: Skipped[] }
  | { status: 'done'; filled: Filled[]; noOption: { sheetRow: number; team: string }[]; skipped?: Skipped[] }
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

/** Rows looked at for the header row, so title rows above it do not stop the write-back. */
const HEADER_SCAN = 10;

/** The header row (0-based) with Order Number and Delivered By, and its columns; null when no such row is near the top. */
export const headerRowOf = (rows: readonly (readonly string[])[]): { at: number; numCol: number; col: number; statusCol?: number } | null => {
  for (let at = 0; at < Math.min(HEADER_SCAN, rows.length); at++) {
    const h = findHeaders(rows[at] ?? []);
    if (!h.ok) continue;
    const { orderNumber: numCol, deliveredBy: col, status: statusCol } = h.columns.optional;
    if (numCol !== undefined && col !== undefined) return { at, numCol, col, statusCol };
  }
  return null;
};

/** `projectIds`: only these projects' orders (a team just given in the portal); other rows' issues are left alone. */
/** `dryRun`: reads only; returns what would be written (the KAM team write-back check). */
export const fillDeliveredBy = async (tab: WriteBackTab, cells: SheetCells, now: Date = new Date(), projectIds?: string[], opts: { dryRun?: boolean } = {}): Promise<WriteBackResult> => {
  const dry = !!opts.dryRun;
  if (!dry && !(await fillSwitchOn())) return { status: 'off' };
  // The header row is found in the tab itself (title rows may sit above it); its names decide the two columns.
  const head = headerRowOf(tab.rows);
  if (!head) {
    const opt = tab.headers.columns.optional;
    return { status: 'nothing', reason: opt.orderNumber === undefined ? 'no Order Number column' : 'no Delivered By column' };
  }
  const { numCol, col, statusCol } = head;
  const { id: sourceId, spreadsheetId, tabName } = tab.source;

  // Sheet row (1-based, as the sheet numbers it) of each Order Number below the header; the first one wins.
  const rowOf = new Map<string, number>();
  tab.rows.forEach((r, i) => {
    const n = normaliseOrderNumber(r[numCol] ?? '');
    if (i > head.at && n && !rowOf.has(n)) rowOf.set(n, i + 1);
  });
  // The orders named in this tab, whatever tab they were first read from, and this tab's own orders.
  const orders = await prisma.order.findMany({
    where: { AND: [{ OR: [{ orderKey: { in: [...rowOf.keys()] } }, { sourceId, sheetRow: { not: null } }, { kamStatusPending: true }] }, ...(projectIds ? [{ projectId: { in: projectIds } }] : [])] },
    select: {
      id: true,
      orderKey: true,
      orderNumber: true,
      sheetRow: true,
      kamStatus: true,
      kamTeamPending: true,
      kamTeamTabId: true,
      kamStatusPending: true,
      deliveredByTeamId: true,
      deliveredByTeam: { select: { name: true } },
      project: { select: { teamId: true, team: { select: { name: true } } } },
    },
  });
  // ADR 0158: `force` is a team the portal gave (or a row copied to a new tab): written even over another team.
  type Want = { orderId: string; sheetRow: number; cell: string; orderNumber: string; teamId: string; team: string; row: string[]; force: boolean };
  const wants: Want[] = [];
  /** Orders whose cell already names the portal team: nothing to write, the mark is done. */
  const matched: string[] = [];
  /** ADR 0158: NRA turned WIP in the portal, to be written to Order status. */
  const statusWants: { orderId: string; cell: string; value: string }[] = [];
  /** A waiting status with no row or no Order status column in this tab: nothing to write, so the mark is cleared. */
  const statusGone: string[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<number>();
  for (const o of orders) {
    const key = normaliseOrderKey(o.orderKey);
    const label = o.orderNumber ?? key;
    if (key.includes('|')) continue;
    if (tipMainKeyOf(key)) {
      skipped.push({ orderNumber: label, why: 'tip row' });
      continue;
    }
    // Where the Order Number is in this tab; the stored row when it still holds it.
    const stored = o.sheetRow;
    const at = stored && stored - 1 > head.at && normaliseOrderNumber(tab.rows[stored - 1]?.[numCol] ?? '') === key ? stored : rowOf.get(key);
    if (!at) {
      if (o.kamStatusPending) statusGone.push(o.id);
      skipped.push({ orderNumber: label, why: 'row not found' });
      continue;
    }
    if (seen.has(at)) continue;
    const row = tab.rows[at - 1];
    if (o.kamStatusPending && statusCol !== undefined) statusWants.push({ orderId: o.id, cell: `${columnName(statusCol)}${at}`, value: o.kamStatus });
    else if (o.kamStatusPending) statusGone.push(o.id);
    const teamId = o.deliveredByTeamId ?? o.project.teamId;
    const teamName = o.deliveredByTeamId ? o.deliveredByTeam?.name : o.project.team?.name;
    if (!teamId || !teamName) {
      skipped.push({ orderNumber: label, why: 'no team' });
      continue;
    }
    // ADR 0158: the portal's main team always wins in the tab being written (the current tab): a cell naming another
    // team, a hand edit or a row copied from last month, is written over. Older tabs are never written.
    const force = true;
    const text = (row[col] ?? '').trim();
    if (text !== '' && !force) {
      skipped.push({ orderNumber: label, why: 'cell not empty' });
      continue;
    }
    seen.add(at);
    wants.push({ orderId: o.id, sheetRow: at, cell: `${columnName(col)}${at}`, orderNumber: label, teamId, team: teamName, row, force });
  }
  // A forced cell that already names the team (or one of its aliases) needs no write.
  if (wants.some((w) => w.force)) {
    const aliasRows = await prisma.teamAlias.findMany({ where: { teamId: { in: [...new Set(wants.map((w) => w.teamId))] } }, select: { teamId: true, text: true } });
    for (const w of [...wants]) {
      const text = (w.row[col] ?? '').trim();
      if (!w.force || text === '' || !optionFor([text], w.team, aliasRows.filter((a) => a.teamId === w.teamId).map((a) => a.text))) continue;
      matched.push(w.orderId);
      wants.splice(wants.indexOf(w), 1);
      skipped.push({ orderNumber: w.orderNumber, why: 'cell not empty' });
    }
  }
  if (statusGone.length && !dry) {
    console.info(`KAM write-back: ${statusGone.length} order status(es) not in this tab; nothing to write`);
    await prisma.order.updateMany({ where: { id: { in: statusGone } }, data: { kamStatusPending: false } });
  }
  if (matched.length && !dry) await prisma.order.updateMany({ where: { id: { in: matched } }, data: { kamTeamPending: false, kamTeamTabId: sourceId } });
  if (statusWants.length && !dry) {
    // Written on its own, so a team with no option never holds the status back. A failure keeps the mark: next sync.
    try {
      await cells.writeCells(spreadsheetId, tabName, statusWants.map((w) => ({ cell: w.cell, value: w.value })));
      await prisma.order.updateMany({ where: { id: { in: statusWants.map((w) => w.orderId) } }, data: { kamStatusPending: false } });
    } catch (err) {
      console.warn('KAM write-back could not write Order status, retried next sync:', (err as Error).message.slice(0, 200));
    }
  }
  const resolve = (keep: Set<number>) => (projectIds || dry ? Promise.resolve() : resolveOthers(sourceId, keep, now));
  if (wants.length === 0) {
    await resolve(new Set());
    return { status: 'nothing', reason: orders.length ? 'no empty Delivered By cell with a team' : '0 candidates', skipped };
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
      if (!dry) await issue(sourceId, w.sheetRow, w.orderNumber, `${NO_OPTION_PREFIX}${w.team}`, w.row);
    }
  }
  const batch = ready.sort((x, y) => x.sheetRow - y.sheetRow).slice(0, dry ? undefined : PER_RUN);
  const openRows = new Set(noOption.map((n) => n.sheetRow));
  if (batch.length === 0) {
    await resolve(openRows);
    return { status: 'done', filled: [], noOption, skipped };
  }

  if (dry) return { status: 'done', filled: batch.map((b) => ({ sheetRow: b.sheetRow, orderNumber: b.orderNumber, text: b.text })), noOption, skipped };
  try {
    // Read again just before writing: a person may have filled the cell since the sync read the tab.
    // A team the portal gave (ADR 0158) is written whatever the cell holds.
    const fresh = await cells.readCells(spreadsheetId, tabName, batch.map((b) => b.cell));
    const still = batch.filter((b) => b.force || (fresh.get(b.cell) ?? '').trim() === '');
    if (still.length) await cells.writeCells(spreadsheetId, tabName, still.map((b) => ({ cell: b.cell, value: b.text })));
    // Written, or filled by a person meanwhile (an empty-cell fill only): the portal's mark is done for this tab.
    await prisma.order.updateMany({ where: { id: { in: batch.map((b) => b.orderId) } }, data: { kamTeamPending: false, kamTeamTabId: sourceId } });
    await setProblem(null);
    await resolve(openRows);
    const late = batch.filter((b) => !still.includes(b)).map((b) => ({ orderNumber: b.orderNumber, why: 'cell not empty' as const }));
    return { status: 'done', filled: still.map((b) => ({ sheetRow: b.sheetRow, orderNumber: b.orderNumber, text: b.text })), noOption, skipped: [...skipped, ...late] };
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
  const head = headerRowOf(rows);
  const headers = findHeaders(rows[head?.at ?? 0] ?? []);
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
  if ((out.status === 'done' || out.status === 'nothing') && out.skipped?.length) {
    // The unusual reasons first; a filled cell is the common case.
    const shown = [...out.skipped].sort((x, y) => SKIP_ORDER.indexOf(x.why) - SKIP_ORDER.indexOf(y.why)).slice(0, SKIP_LINES);
    for (const k of shown) console.info(`KAM write-back (${where}): ${k.orderNumber} skipped: ${k.why}`);
    if (out.skipped.length > shown.length) console.info(`KAM write-back (${where}): ${out.skipped.length - shown.length} more skipped`);
  }
  return out;
};

/** Per-order "skipped" lines in one run's log at most; the rest are counted. */
const SKIP_LINES = 50;
const SKIP_ORDER: Skipped['why'][] = ['row not found', 'no team', 'tip row', 'cell not empty'];

/** "cell not empty 1180, row not found 2" */
const skipCounts = (skipped: readonly Skipped[] = []): string => {
  const n = new Map<string, number>();
  for (const k of skipped) n.set(k.why, (n.get(k.why) ?? 0) + 1);
  return [...n].map(([why, c]) => `${why} ${c}`).join(', ');
};

/** "Filled Delivered By: 0 (why)", or one "row 427 → Game Rangers | Rafsan" per write, with what was skipped. */
export const fillSummary = (r: FillRun): string => {
  const counts = (r.status === 'done' || r.status === 'nothing') && r.skipped?.length ? `; skipped: ${skipCounts(r.skipped)}` : '';
  if (r.status === 'done' && r.filled.length) return filledLines(r.filled).join('; ') + counts;
  if (r.status === 'done') return `Filled Delivered By: 0 (${r.noOption.length ? `no option for ${[...new Set(r.noOption.map((x) => x.team))].join(', ')}` : 'nothing to write'})${counts}`;
  if (r.status === 'nothing') return `Filled Delivered By: 0 (${r.reason})${counts}`;
  if (r.status === 'skipped') return `Delivered By not filled: ${r.reason}`;
  if (r.status === 'off') return 'Delivered By not filled: switched off';
  return `Delivered By not filled: ${r.message}`;
};
