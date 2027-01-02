import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0158: an order with no Instruction Sheet is added with one notice and gets the link once; the portal owns the
// team (a sheet edit changes nothing, a portal change is written to Delivered By, a copied row in a new tab gets the
// portal's team); a team given turns NRA into WIP, also in the sheet; a failed write retries and nothing reverts.

vi.mock('../../src/lib/prisma', async () => ({
  prisma: (await import('../helpers/db')).createTestPrisma(),
}));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', () => ({ queueFanout: async () => undefined }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { findHeaders } from '../../src/lib/google/headers';
import { prisma } from '../../src/lib/prisma';
import { parseRow } from '../../src/modules/Sync/kam.row';
import { NO_SHEET_LINE, onOrderTeamGiven } from '../../src/modules/Sync/kam.teamOwner';
import { fillDeliveredBy, type SheetCells, type WriteBackTab } from '../../src/modules/Sync/kam.writeBack';
import { syncOrdersFromTab, syncProjectOrders, syncProjectSelect } from '../../src/modules/Work/work.orderSync';
import { moveToTeam } from '../../src/modules/Work/work.thread';

const tag = randomUUID().slice(0, 8);
const TAG = tag.toUpperCase();
const alpha = `to_${tag}_alpha`;
const client = (n: number) => `TO${tag}-${n}`;
const num = (n: number) => `FO${TAG}T${n}`;
const NAME_A = `TO Team A ${tag}`;
const NAME_B = `TO Team B ${tag}`;
const units: string[] = [];
let userId = '';
let sourceId = '';
let line = '';
let teamA = '';
let teamB = '';

// Order Number A, Delivered By B, Order status C.
const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet'];
type R = { order: string; client: string; team?: string; status?: string; link?: string };
const row = (r: R) => [r.order, r.team ?? '', r.status ?? 'WIP', '20/12/2026', alpha, r.client, '$500', '$100', '30/12/2026 18:00', r.link ?? `https://docs.example/${r.order}`];
const headers = findHeaders(HEADER);
const tabOf = (...rows: R[]) => [HEADER, ...rows.map(row)];
const sync = (tab: string[][]) => {
  if (!headers.ok) throw new Error('headers');
  return syncOrdersFromTab(sourceId, tab, headers.columns, new Date(), true);
};
const writeTab = (tab: string[][]): WriteBackTab => {
  if (!headers.ok) throw new Error('headers');
  return { source: { id: sourceId, spreadsheetId: 'x', tabName: `to ${tag}` }, rows: tab, headers: { columns: headers.columns } };
};

/** A fake sheet: records writes; `fail` makes every write throw. */
const fakeCells = (tab: string[][], fail = false) => {
  const writes: { cell: string; value: string }[] = [];
  const cells: SheetCells = {
    listOptions: async () => [NAME_A, NAME_B],
    readCells: async (_s, _t, list) => new Map(list.map((c) => [c, tab[Number(c.slice(1)) - 1]?.[c.charCodeAt(0) - 65] ?? ''])),
    writeCells: async (_s, _t, list) => {
      if (fail) throw new Error('quota exceeded');
      writes.push(...list);
    },
  };
  return { cells, writes };
};

const thread = async (n: number, teamId: string | null, opts: { status?: 'WIP' | 'NRA' | 'REVISION'; tabId?: string | null } = {}) => {
  const c = client(n);
  const status = opts.status ?? 'WIP';
  const name = teamId === teamA ? NAME_A : teamId === teamB ? NAME_B : null;
  const p = await prisma.project.create({
    data: { projectKey: `${c.toLowerCase()}|${alpha}`, name: `${c} | ${alpha} | $500`, clientUserId: c, profileName: alpha, sourceId, rowHash: 'h', teamId, serviceLineId: teamId ? line : null, deliveredBy: name, status, lastSyncedAt: new Date() },
    select: { id: true },
  });
  const o = await prisma.order.create({
    data: {
      projectId: p.id, orderKey: num(n), orderNumber: num(n), kamStatus: status, valueCents: BigInt(10000), instructionUrl: `https://docs.example/${num(n)}`,
      deliveredBy: name, deliveredByTeamId: teamId, sourceId, sheetRow: 2, kamTeamTabId: opts.tabId === undefined ? (teamId ? sourceId : null) : opts.tabId,
    },
    select: { id: true },
  });
  await prisma.project.update({ where: { id: p.id }, data: { currentOrderId: o.id } });
  return { projectId: p.id, orderId: o.id, client: c };
};
const orderOf = (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, select: { kamStatus: true, kamTeamPending: true, kamStatusPending: true, kamTeamTabId: true, instructionUrl: true, deliveredByTeamId: true, project: { select: { teamId: true, status: true } } } });
const issuesOf = (n: number) => prisma.syncIssue.findMany({ where: { sourceId, orderNumber: num(n), resolvedAt: null, reason: 'BAD_VALUE' } });
const portalMove = async (projectId: string, orderId: string, teamId: string, name: string) => {
  const tree = await getOrgTree();
  await prisma.$transaction((tx) => moveToTeam(tx, tree, { projectId, orderId, team: { id: teamId, name, serviceLineId: line }, actorId: userId, side: 'OPERATION', how: 'PORTAL', now: new Date() }));
};

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `TO-${tag}`, fullName: 'Nusrat Jahan', email: `to-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  let ops = (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id;
  if (!ops) {
    ops = (await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
    units.push(ops);
  }
  line = (await prisma.orgUnit.create({ data: { name: `Web Design ${tag}`, type: 'SERVICE_LINE', parentId: ops }, select: { id: true } })).id;
  units.push(line);
  teamA = (await prisma.orgUnit.create({ data: { name: NAME_A, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  teamB = (await prisma.orgUnit.create({ data: { name: NAME_B, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(teamA, teamB);
  await prisma.profile.create({ data: { name: alpha } });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `to ${tag}`, createdById: userId },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `TO${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.notification.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ids, ...orderIds] } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.syncIssue.deleteMany({ where: { sourceId } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await prisma.profile.deleteMany({ where: { name: alpha } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userId } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('ADR 0158: no Instruction Sheet', () => {
  it('an order without a sheet is added with one notice; a later sync adds the link once', async () => {
    const t = await thread(1, teamA);
    if (!headers.ok) throw new Error('headers');
    const raw = row({ order: num(2), client: t.client, team: NAME_A, link: '' });
    const parsed = parseRow(raw, headers.columns, { employees: new Map(), aliases: new Map(), profiles: new Map() });
    if (parsed.kind !== 'row') throw new Error('row');
    const tree = await getOrgTree();
    const out = await prisma.$transaction(async (tx) => {
      const project = await tx.project.findUniqueOrThrow({ where: { id: t.projectId }, select: syncProjectSelect });
      return syncProjectOrders(tx, tree, { project, rows: [{ row: parsed.row, sheetRow: 3 }], sourceId, actorId: null, trigger: 'JOB' as never, addKeys: new Set([num(2)]), now: new Date() });
    });
    expect(out.blocked).toHaveLength(0);
    expect(out.added).toHaveLength(1);
    const added = await prisma.order.findFirstOrThrow({ where: { projectId: t.projectId, orderKey: num(2) }, select: { id: true, instructionUrl: true } });
    expect(added.instructionUrl).toBeNull();
    const lines = () => prisma.workEvent.findMany({ where: { orderId: added.id, type: 'INSTRUCTION_SHEET' }, select: { meta: true } });
    expect(await lines()).toEqual([{ meta: expect.objectContaining({ url: null, missing: true }) }]);
    expect(NO_SHEET_LINE).toBe('Instruction sheet not found. Sales, please add it in the KAM sheet.');

    const withLink = tabOf({ order: num(1), client: t.client, team: NAME_A }, { order: num(2), client: t.client, team: NAME_A, link: 'https://docs.example/late' });
    await Promise.allSettled([sync(withLink), sync(withLink)]);
    await sync(withLink);
    expect((await orderOf(added.id)).instructionUrl).toBe('https://docs.example/late');
    const all = await lines();
    expect(all).toHaveLength(2);
    expect(all.filter((l) => (l.meta as { url?: string }).url === 'https://docs.example/late')).toHaveLength(1);
  });
});

describe('ADR 0158: the portal owns the team', () => {
  it('a portal team change is written to Delivered By, and the next sync keeps it', async () => {
    const t = await thread(3, teamA);
    await portalMove(t.projectId, t.orderId, teamB, NAME_B);
    expect(await orderOf(t.orderId)).toMatchObject({ kamTeamPending: true, deliveredByTeamId: teamB });
    const tab = tabOf({ order: num(3), client: t.client, team: NAME_A });
    const { cells, writes } = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), cells, new Date(), [t.projectId]);
    expect(writes).toContainEqual({ cell: 'B2', value: NAME_B });
    expect((await orderOf(t.orderId)).kamTeamPending).toBe(false);
    await sync(tabOf({ order: num(3), client: t.client, team: NAME_B }));
    expect((await orderOf(t.orderId)).deliveredByTeamId).toBe(teamB);
  });

  it('a hand edit of Delivered By: no switch, no issue, and the next write-back puts the portal team back', async () => {
    const t = await thread(4, teamA);
    const tab = tabOf({ order: num(4), client: t.client, team: NAME_B });
    await sync(tab);
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamA, project: { teamId: teamA } });
    expect(await issuesOf(4)).toHaveLength(0);
    const { cells, writes } = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), cells, new Date(), [t.projectId]);
    expect(writes).toEqual([{ cell: 'B2', value: NAME_A }]);
    // A cell that already names the portal team is left alone.
    const same = tabOf({ order: num(4), client: t.client, team: NAME_A });
    const again = fakeCells(same);
    await fillDeliveredBy(writeTab(same), again.cells, new Date(), [t.projectId]);
    expect(again.writes).toHaveLength(0);
  });

  it('an order whose row is only in an older tab is never written', async () => {
    const t = await thread(10, teamA);
    await portalMove(t.projectId, t.orderId, teamB, NAME_B);
    const current = tabOf({ order: `${num(10)}X`, client: t.client, team: NAME_A });
    const { cells, writes } = fakeCells(current);
    await fillDeliveredBy(writeTab(current), cells, new Date(), [t.projectId]);
    expect(writes).toHaveLength(0);
  });

  it('a row copied to a new tab with an older Delivered By gets the portal team on the first sync', async () => {
    const t = await thread(5, teamA, { tabId: randomUUID() });
    const tab = tabOf({ order: num(5), client: t.client, team: NAME_B });
    const { cells, writes } = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), cells, new Date(), [t.projectId]);
    expect(writes).toContainEqual({ cell: 'B2', value: NAME_A });
    expect((await orderOf(t.orderId)).kamTeamTabId).toBe(sourceId);
    // Written once: the next run, reading the written cell, leaves it alone.
    const fixed = tabOf({ order: num(5), client: t.client, team: NAME_A });
    const again = fakeCells(fixed);
    await fillDeliveredBy(writeTab(fixed), again.cells, new Date(), [t.projectId]);
    expect(again.writes).toHaveLength(0);
  });
});

describe('ADR 0158: waiting status', () => {
  it('is cleared when the order has no row in the tab, so it never stays stuck', async () => {
    const t = await thread(11, null, { status: 'NRA' });
    await portalMove(t.projectId, t.orderId, teamA, NAME_A);
    expect((await orderOf(t.orderId)).kamStatusPending).toBe(true);
    const other = tabOf({ order: `${num(11)}Y`, client: t.client });
    await fillDeliveredBy(writeTab(other), fakeCells(other).cells, new Date(), [t.projectId]);
    expect(await orderOf(t.orderId)).toMatchObject({ kamStatusPending: false, kamStatus: 'WIP' });
  });

  it('holds back only its own order: another order of the thread still follows the sheet', async () => {
    const t = await thread(12, teamA, { status: 'NRA' });
    const second = await prisma.order.create({ data: { projectId: t.projectId, orderKey: `${num(12)}B`, orderNumber: `${num(12)}B`, kamStatus: 'WIP', valueCents: BigInt(10000), instructionUrl: 'https://docs.example/b', sourceId, sheetRow: 3 }, select: { id: true } });
    await prisma.$transaction((tx) => onOrderTeamGiven(tx, t.orderId));
    await sync(tabOf({ order: num(12), client: t.client, team: NAME_A, status: 'NRA' }, { order: `${num(12)}B`, client: t.client, status: 'Revision' }));
    expect((await orderOf(t.orderId)).kamStatus).toBe('WIP');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: second.id }, select: { kamStatus: true } })).kamStatus).toBe('REVISION');
  });
});

describe('ADR 0158: a team given turns NRA into WIP', () => {
  it('by the sync: NRA becomes WIP in the portal and in Order status', async () => {
    const t = await thread(6, null, { status: 'NRA' });
    const tab = tabOf({ order: num(6), client: t.client, team: NAME_A, status: 'NRA' });
    await sync(tab);
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamA, kamStatus: 'WIP', kamStatusPending: true, kamTeamPending: true, project: { status: 'WIP' } });
    // The sheet still says NRA before the write: it is not read back.
    await sync(tab);
    expect((await orderOf(t.orderId)).kamStatus).toBe('WIP');
    const { cells, writes } = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), cells, new Date(), [t.projectId]);
    expect(writes).toContainEqual({ cell: 'C2', value: 'WIP' });
    expect((await orderOf(t.orderId)).kamStatusPending).toBe(false);
  });

  it('on every sync: an order that already had a team and is NRA becomes WIP; one with no team stays NRA', async () => {
    const had = await thread(13, teamA, { status: 'NRA' });
    const none = await thread(14, null, { status: 'NRA' });
    const tab = tabOf({ order: num(13), client: had.client, team: NAME_A, status: 'NRA' }, { order: num(14), client: none.client, status: 'NRA' });
    await sync(tab);
    expect(await orderOf(had.orderId)).toMatchObject({ kamStatus: 'WIP', kamStatusPending: true, kamTeamPending: false, project: { status: 'WIP' } });
    expect(await orderOf(none.orderId)).toMatchObject({ kamStatus: 'NRA', kamStatusPending: false });
    const { cells, writes } = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), cells, new Date(), [had.projectId, none.projectId]);
    expect(writes).toContainEqual({ cell: 'C2', value: 'WIP' });
    expect(writes).not.toContainEqual({ cell: 'C3', value: 'WIP' });
  });

  it('by the portal: NRA becomes WIP; other statuses are untouched', async () => {
    const nra = await thread(7, teamA, { status: 'NRA' });
    await portalMove(nra.projectId, nra.orderId, teamB, NAME_B);
    expect(await orderOf(nra.orderId)).toMatchObject({ kamStatus: 'WIP', kamStatusPending: true });
    const rev = await thread(8, teamA, { status: 'REVISION' });
    await portalMove(rev.projectId, rev.orderId, teamB, NAME_B);
    expect(await orderOf(rev.orderId)).toMatchObject({ kamStatus: 'REVISION', kamStatusPending: false, kamTeamPending: true });
    const tab = tabOf({ order: num(8), client: rev.client, team: NAME_A, status: 'Revision' });
    const { cells, writes } = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), cells, new Date(), [rev.projectId]);
    expect(writes.filter((w) => w.cell.startsWith('C'))).toHaveLength(0);
  });
});

describe('ADR 0158: a failed write', () => {
  it('is retried on the next sync and nothing reverts', async () => {
    const t = await thread(9, teamA, { status: 'NRA' });
    await portalMove(t.projectId, t.orderId, teamB, NAME_B);
    const tab = tabOf({ order: num(9), client: t.client, team: NAME_A, status: 'NRA' });
    const broken = fakeCells(tab, true);
    await fillDeliveredBy(writeTab(tab), broken.cells, new Date(), [t.projectId]);
    expect(await orderOf(t.orderId)).toMatchObject({ kamTeamPending: true, kamStatusPending: true });
    await sync(tab);
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamB, kamStatus: 'WIP', project: { teamId: teamB } });
    const ok = fakeCells(tab);
    await fillDeliveredBy(writeTab(tab), ok.cells, new Date(), [t.projectId]);
    expect(ok.writes).toEqual(expect.arrayContaining([{ cell: 'B2', value: NAME_B }, { cell: 'C2', value: 'WIP' }]));
    expect(await orderOf(t.orderId)).toMatchObject({ kamTeamPending: false, kamStatusPending: false, kamStatus: 'WIP' });
  });
});
