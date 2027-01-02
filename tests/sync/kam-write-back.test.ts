import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0151: the sync writes the portal team's dropdown text into an empty Delivered By cell of the current tab, and
// nothing else. A fake sheet stands in for Google.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
// The status sync and the new-order import are stood in for: these tests are about the write-back step of a run.
const { statusRun, logged } = vi.hoisted(() => ({ statusRun: vi.fn(), logged: [] as { message: string }[] }));
vi.mock('../../src/modules/Sync/kam.status', () => ({ runStatusSyncInSlot: statusRun }));
vi.mock('../../src/modules/Work/work.kamImport', () => ({ autoImportNew: async () => ({ status: 'done', created: 0, joined: 0, skipped: [], log: { created: 0, joined: 0, skipped: 0, items: [] } }) }));
vi.mock('../../src/modules/Sync/sync.importLog', () => ({
  lastSyncLog: async () => null,
  skippedKey: () => '',
  logImportRun: async (row: { message: string }) => void logged.push(row),
}));

import { findHeaders } from '../../src/lib/google/headers';
import { SheetNotWritableError, SheetsError } from '../../src/lib/google/sheetsClient';
import { prisma } from '../../src/lib/prisma';
import { FILL_PROBLEM_KEY, FILL_SWITCH_KEY, fillDeliveredBy, filledLines, fillProblem, NO_OPTION_PREFIX, optionFor, runFill, setFillSwitch, WRITE_FAILED_PREFIX, type SheetCells } from '../../src/modules/Sync/kam.writeBack';
import { runKamSync } from '../../src/modules/Sync/kam.run';

const tag = randomUUID().slice(0, 8);
const TAG = tag.toUpperCase();
const num = (n: number) => `FO${TAG}W${n}`;
const ASTRA = `Team Astra ${tag}`;
const RANGERS = `Game Rangers ${tag}`;
const HEADER = ['Order Number', 'Client User ID', 'Profile Name', 'Delivered By', 'Order status'];
const headers = findHeaders(HEADER);
let userId = '';
let sourceId = '';
let astra = '';
let rangers = '';
let lineId = '';
const units: string[] = [];
const projects: string[] = [];

/** A project of the team with one order in sheet row `row`. */
const order = async (n: number, teamId: string | null, row: number) => {
  const p = await prisma.project.create({
    data: { projectKey: `wb${tag}-${n}|prof`, name: `wb ${n}`, clientUserId: `WB${tag}-${n}`, profileName: 'prof', sourceId, rowHash: 'h', teamId, status: 'WIP', lastSyncedAt: new Date() },
    select: { id: true },
  });
  projects.push(p.id);
  await prisma.order.create({ data: { projectId: p.id, orderKey: num(n), orderNumber: num(n), kamStatus: 'WIP', sourceId, sheetRow: row, deliveredByTeamId: teamId } });
};
const tabOf = (...rows: [number, string][]) => {
  if (!headers.ok) throw new Error('headers');
  // Rows are placed at their sheet row; the gaps are empty rows.
  const all: string[][] = [HEADER];
  for (const [n, deliveredBy] of rows) all.push([num(n), `WB${tag}-${n}`, 'prof', deliveredBy, 'WIP']);
  return { source: { id: sourceId, spreadsheetId: 'sheet', tabName: 'January 2027' }, rows: all, headers };
};
const fake = (over: Partial<SheetCells> = {}) => {
  const written: { cell: string; value: string }[][] = [];
  const cells: SheetCells = {
    listOptions: vi.fn(async () => [`${RANGERS} | Rafsan`, `${ASTRA} | Rabby`, `${ASTRA} | Karim`, 'Done']),
    readCells: vi.fn(async (_s: string, _t: string, list: string[]) => new Map(list.map((c) => [c, '']))),
    writeCells: vi.fn(async (_s: string, _t: string, list: { cell: string; value: string }[]) => void written.push(list)),
    ...over,
  };
  return { cells, written };
};
const issues = () => prisma.syncIssue.findMany({ where: { sourceId, resolvedAt: null }, select: { sheetRow: true, detail: true } });

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `WB-${tag}`, fullName: 'Farhana Islam', email: `wb-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  let dept = (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id;
  if (!dept) {
    dept = (await prisma.orgUnit.create({ data: { name: `Operation ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
    units.push(dept);
  }
  const line = (lineId = (await prisma.orgUnit.create({ data: { name: `Web ${tag}`, type: 'SERVICE_LINE', parentId: dept }, select: { id: true } })).id);
  astra = (await prisma.orgUnit.create({ data: { name: ASTRA, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  rangers = (await prisma.orgUnit.create({ data: { name: RANGERS, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(line, astra, rangers);
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'sheet', tabName: `wb ${tag}`, createdById: userId },
      select: { id: true },
    })
  ).id;
});

afterEach(async () => {
  await prisma.syncIssue.deleteMany({ where: { sourceId } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [FILL_SWITCH_KEY, FILL_PROBLEM_KEY] } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  projects.length = 0;
});

afterAll(async () => {
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('optionFor (no database)', () => {
  it('matches the team part before "|", ignoring case and spaces, and takes the first option', () => {
    expect(optionFor(['Game Rangers | Rafsan', 'Team Astra | Rabby', 'Team Astra | Karim'], '  team ASTRA ')).toBe('Team Astra | Rabby');
    expect(optionFor(['Game Rangers | Rafsan'], 'Team Astra')).toBeNull();
    expect(optionFor(['Astra Crew | Rabby'], 'Team Astra', ['astra crew'])).toBe('Astra Crew | Rabby');
  });
});

describe('fillDeliveredBy', () => {
  it('an empty cell gets the dropdown text of the main team; the log line names the row', async () => {
    await order(1, astra, 2);
    const { cells, written } = fake();
    const out = await fillDeliveredBy(tabOf([1, '']), cells);
    expect(out).toMatchObject({ status: 'done', filled: [{ sheetRow: 2, orderNumber: num(1), text: `${ASTRA} | Rabby` }] });
    // Delivered By is the 4th column: D.
    expect(written).toEqual([[{ cell: 'D2', value: `${ASTRA} | Rabby` }]]);
    expect(cells.listOptions).toHaveBeenCalledWith('sheet', 'January 2027', 3);
    if (out.status === 'done') expect(filledLines(out.filled)).toEqual([`Filled Delivered By: row 2 → ${ASTRA} | Rabby`]);
  });

  it('ADR 0158: a cell naming another team is written over, in the tab or when it was filled just before the write', async () => {
    await order(2, astra, 2);
    await order(3, rangers, 3);
    const { cells, written } = fake({ readCells: vi.fn(async () => new Map([['D3', 'Someone | typed this']])) });
    const out = await fillDeliveredBy(tabOf([2, `${RANGERS} | Rafsan`], [3, '']), cells);
    expect(out).toMatchObject({ status: 'done' });
    expect(written).toEqual([[{ cell: 'D2', value: `${ASTRA} | Rabby` }, { cell: 'D3', value: `${RANGERS} | Rafsan` }]]);
  });

  it('no option for the team: nothing is written and a sync issue says so; it closes once the cell names the team', async () => {
    const other = (await prisma.orgUnit.create({ data: { name: `Pixel Squad ${tag}`, type: 'TEAM', parentId: lineId }, select: { id: true } })).id;
    units.push(other);
    await order(4, other, 2);
    const { cells, written } = fake();
    const out = await fillDeliveredBy(tabOf([4, '']), cells);
    expect(out).toMatchObject({ status: 'done', filled: [], noOption: [{ sheetRow: 2, team: `Pixel Squad ${tag}` }] });
    expect(written).toEqual([]);
    expect(await issues()).toEqual([{ sheetRow: 2, detail: `${NO_OPTION_PREFIX}Pixel Squad ${tag}` }]);

    // ADR 0158: it closes once the cell names the team.
    await fillDeliveredBy(tabOf([4, `Pixel Squad ${tag}`]), cells);
    expect(await issues()).toEqual([]);
  });

  it('switch off: no reads, no writes', async () => {
    await order(5, astra, 2);
    await setFillSwitch(false, userId);
    const { cells } = fake();
    expect(await fillDeliveredBy(tabOf([5, '']), cells)).toEqual({ status: 'off' });
    expect(cells.listOptions).not.toHaveBeenCalled();
    expect(cells.writeCells).not.toHaveBeenCalled();
  });

  it('no Editor access: a clear message for Settings, no throw; a later good write clears it', async () => {
    await order(6, astra, 2);
    const message = "The portal can't write to the sheet: share it as Editor with sta-portal@example.iam.gserviceaccount.com";
    const denied = fake({ writeCells: vi.fn(async () => Promise.reject(new SheetNotWritableError(message))) });
    expect(await fillDeliveredBy(tabOf([6, '']), denied.cells)).toEqual({ status: 'no-access', message });
    expect(await fillProblem()).toBe(message);

    await fillDeliveredBy(tabOf([6, '']), fake().cells);
    expect(await fillProblem()).toBeNull();
  });

  it('another write error becomes a sync issue and never throws', async () => {
    await order(7, astra, 2);
    const broken = fake({ writeCells: vi.fn(async () => Promise.reject(new SheetsError('Google Sheets returned 500 on write'))) });
    expect(await fillDeliveredBy(tabOf([7, '']), broken.cells)).toMatchObject({ status: 'failed' });
    expect(await issues()).toEqual([{ sheetRow: 2, detail: `${WRITE_FAILED_PREFIX}Google Sheets returned 500 on write` }]);
  });

  it('an order with no team, or whose row moved, is found by its number; no team writes nothing', async () => {
    await order(8, null, 2);
    await order(9, astra, 2); // stored row 2, but the order is now in row 3
    const { cells, written } = fake();
    await fillDeliveredBy(tabOf([8, ''], [9, '']), cells);
    expect(written).toEqual([[{ cell: 'D3', value: `${ASTRA} | Rabby` }]]);
  });
});

describe('every run fills, not only when a status changed (bug: FO2153988D044)', () => {
  // The run reads the current tab itself when the status step gave it none; the current tab here is this test's.
  const asCurrent = () => vi.spyOn(prisma.sheetSource, 'findFirst').mockResolvedValue({ id: sourceId, spreadsheetId: 'sheet', tabName: 'January 2027' } as never);
  const readTabOf = (tab: ReturnType<typeof tabOf>) => vi.fn(async () => tab.rows);

  afterEach(() => {
    vi.restoreAllMocks();
    logged.length = 0;
  });

  it('"Update order statuses" with the slot just used (no status run, no tab): the empty cell is filled', async () => {
    await order(20, rangers, 2);
    asCurrent();
    statusRun.mockResolvedValue({ status: 'busy', syncedAt: new Date(), nextAt: new Date() });
    const { cells, written } = fake();
    await runKamSync({ readTab: readTabOf(tabOf([20, ''])), cells }, { trigger: 'MANUAL', userId });
    expect(written).toEqual([[{ cell: 'D2', value: `${RANGERS} | Rafsan` }]]);
  });

  it('a run where no status changed and the tab was not handed on still fills, and the log names the row', async () => {
    await order(21, rangers, 2);
    asCurrent();
    statusRun.mockResolvedValue({ status: 'done', changed: 0, rowsRead: 1, syncedAt: new Date() });
    const { cells, written } = fake();
    const res = await runKamSync({ readTab: readTabOf(tabOf([21, ''])), cells }, { trigger: 'SCHEDULE', importWhenBusy: true });
    expect(written).toEqual([[{ cell: 'D2', value: `${RANGERS} | Rafsan` }]]);
    expect(res.logged).toBe(true);
    expect(logged[0].message).toContain(`Filled Delivered By: row 2 → ${RANGERS} | Rafsan`);
  });

  it('says why when it is skipped, and "Filled Delivered By: 0" when there is nothing to fill', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await runFill('sync', {});
    expect(info).toHaveBeenCalledWith('KAM write-back (sync) skipped: no sheet writer');
    await order(22, rangers, 2);
    const { cells, written } = fake();
    await runFill('sync', { cells }, tabOf([22, `${RANGERS} | Rafsan`]));
    expect(written).toEqual([]);
    expect(info).toHaveBeenCalledWith('KAM write-back (sync): Filled Delivered By: 0 (no empty Delivered By cell with a team); skipped: cell not empty 1');
    expect(info).toHaveBeenCalledWith(`KAM write-back (sync): ${num(22)} skipped: cell not empty`);
  });

  it('a team given in the portal fills that order only; other rows and filled cells are left alone', async () => {
    await order(23, rangers, 2);
    await order(24, astra, 3);
    await order(25, astra, 4);
    asCurrent();
    const mine = projects[0];
    const { cells, written } = fake();
    const out = await runFill('team given', { readTab: readTabOf(tabOf([23, ''], [24, ''], [25, `${ASTRA} | Karim`])), cells }, null, [mine]);
    expect(out).toMatchObject({ status: 'done', filled: [{ sheetRow: 2 }] });
    expect(written).toEqual([[{ cell: 'D2', value: `${RANGERS} | Rafsan` }]]);
  });
});

// Bug: every run logged "Filled Delivered By: 0" with no reason (FO5235F215205, goldentak, row 423, Binary Bards).
describe('live tab layout: title rows, live header names, orders first read from another tab', () => {
  // The live KAM header row, as the January 2027 tab has it (first column has no header).
  const LIVE = ['', 'Employee Name', 'Sales Department', 'Incoming Date', 'Platform Source', 'Order Source', 'Profile Name', 'Client User ID', 'Order Number', 'Order Link', 'Category', 'Service Type', 'Instruction Sheet', 'Remarks', 'Responsible Person', 'Order status', 'Delivered By', 'Fiverr Amount'];
  const N = LIVE.indexOf('Order Number');
  const D = LIVE.indexOf('Delivered By');
  const liveRow = (n: number, deliveredBy: string) => {
    const r = LIVE.map(() => '');
    r[N] = num(n);
    r[D] = deliveredBy;
    r[LIVE.indexOf('Client User ID')] = `WB${tag}-${n}`;
    r[LIVE.indexOf('Profile Name')] = 'prof';
    return r;
  };
  /** Two title rows, then the header, then the rows at their places; `at` is the sheet row (1-based). */
  const liveTab = (...rows: [number, string, number][]) => {
    const all: string[][] = [['KAM · Income/Delivered January 2027'], [''], LIVE];
    for (const [n, deliveredBy, at] of rows) {
      while (all.length < at - 1) all.push([]);
      all[at - 1] = liveRow(n, deliveredBy);
    }
    const h = findHeaders(all[0]);
    return { source: { id: sourceId, spreadsheetId: 'sheet', tabName: 'Income/Delivered January 2027' }, rows: all, headers: (h.ok ? h : findHeaders(LIVE)) as typeof headers & { ok: true } };
  };
  afterEach(() => vi.restoreAllMocks());

  it('finds the header below title rows and fills the empty cell with the team option (column Q)', async () => {
    await order(30, rangers, 423);
    const { cells, written } = fake();
    const out = await runFill('sync', { cells }, liveTab([30, '', 423]));
    expect(out).toMatchObject({ status: 'done', filled: [{ sheetRow: 423, orderNumber: num(30) }] });
    expect(written).toEqual([[{ cell: 'Q423', value: `${RANGERS} | Rafsan` }]]);
    expect(cells.listOptions).toHaveBeenCalledWith('sheet', 'Income/Delivered January 2027', D);
  });

  it('fills an order first read from another tab, and one whose stored row moved', async () => {
    await order(31, rangers, 10);
    await order(32, astra, 999);
    await prisma.order.updateMany({ where: { orderKey: num(31) }, data: { sourceId: null } });
    const { cells, written } = fake();
    await runFill('sync', { cells }, liveTab([31, '', 423], [32, '', 424]));
    expect(written).toEqual([[{ cell: 'Q423', value: `${RANGERS} | Rafsan` }, { cell: 'Q424', value: `${ASTRA} | Rabby` }]]);
  });

  it('each "nothing" says why, with one line per skipped order', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { cells } = fake();
    const noCol = { ...liveTab(), rows: [LIVE.filter((h) => h !== 'Delivered By')] };
    expect(await runFill('sync', { cells }, noCol)).toMatchObject({ status: 'nothing', reason: 'no Delivered By column' });
    expect(await runFill('sync', { cells }, liveTab())).toMatchObject({ status: 'nothing', reason: '0 candidates' });
    await order(33, null, 423);
    await order(34, rangers, 424);
    await order(35, astra, 500);
    await prisma.order.updateMany({ where: { orderKey: num(35) }, data: { orderKey: `${num(35)}_TIP`, orderNumber: `${num(35)}_TIP` } });
    await order(36, astra, 600);
    const out = await runFill('sync', { cells }, liveTab([33, '', 423], [34, `${RANGERS} | Rafsan`, 424], [35, '', 500]));
    expect(out).toMatchObject({ status: 'nothing', reason: 'no empty Delivered By cell with a team' });
    for (const line of [`${num(33)} skipped: no team`, `${num(34)} skipped: cell not empty`, `${num(35)}_TIP skipped: tip row`, `${num(36)} skipped: row not found`])
      expect(info).toHaveBeenCalledWith(`KAM write-back (sync): ${line}`);
  });

  it('tip rule of 2027-01-02: an order like FO…_seo is a normal order and gets its Delivered By', async () => {
    await order(38, rangers, 423);
    await prisma.order.updateMany({ where: { orderKey: num(38) }, data: { orderKey: `${num(38)}_SEO`, orderNumber: `${num(38)}_seo` } });
    const tab = liveTab([38, '', 423]);
    tab.rows[422][N] = `${num(38)}_seo`;
    const { cells, written } = fake();
    await runFill('sync', { cells }, tab);
    expect(written).toEqual([[{ cell: 'Q423', value: `${RANGERS} | Rafsan` }]]);
  });

  it('a team given in the portal fills that row of the live tab, read with its title rows', async () => {
    await order(37, rangers, 423);
    vi.spyOn(prisma.sheetSource, 'findFirst').mockResolvedValue({ id: sourceId, spreadsheetId: 'sheet', tabName: 'Income/Delivered January 2027' } as never);
    const { cells, written } = fake();
    await runFill('team given', { readTab: vi.fn(async () => liveTab([37, '', 423]).rows), cells }, null, [projects[0]]);
    expect(written).toEqual([[{ cell: 'Q423', value: `${RANGERS} | Rafsan` }]]);
  });
});
