import { randomUUID } from 'crypto';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// ADR 0143: one normalised order key per Order Number, a changed number renames its order, a number another project
// has raises a sync issue, tip rows count in their main order, and the repair script that merges what was made twice.

vi.mock('../../src/lib/prisma', async () => ({
  prisma: (await import('../helpers/db')).createTestPrisma(),
}));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/modules/Notification/notification.fanout', () => ({
  queueFanout: async () => undefined,
}));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({
  syncProjectGroupSafely: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async () => undefined,
}));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { findHeaders } from '../../src/lib/google/headers';
import { prisma } from '../../src/lib/prisma';
import {
  applyPair,
  applyTip,
  planDedup,
  type DedupOrder,
} from '../../src/modules/Sync/kam.dedup';
import { orderKeyOf, tipMainKeyOf } from '../../src/modules/Sync/kam.mirror';
import {
  autoImportNew,
  kamSheet,
  RENUMBERED,
} from '../../src/modules/Work/work.kamImport';
import {
  planOrders,
  syncOrdersFromTab,
  type ExistingOrder,
} from '../../src/modules/Work/work.orderSync';
import { TIP_NO_MAIN } from '../../src/modules/Work/work.tips';

const tag = randomUUID().slice(0, 8);
const TAG = tag.toUpperCase();
const alpha = `kd_${tag}_alpha`;
const client = (n: number) => `KD${tag}-${n}`;
const num = (n: number) => `FO${TAG}${n}`;
const NAME_A = `KD Team A ${tag}`;
const NAME_B = `KD Team B ${tag}`;
const WEB = `Website Development ${tag}`;
const units: string[] = [];
let userId = '';
let sourceId = '';
let teamA = '';
let teamB = '';

const HEADER = [
  'Order Number',
  'Delivered By',
  'Order status',
  'Incoming Date',
  'Profile Name',
  'Client User ID',
  'Total Project Value',
  'Delivered Amount',
  'Deli_Last_Time',
  'Instruction Sheet',
  'Category',
];
type R = { order: string; client: string; team?: string; amount?: string };
const row = (r: R) => [
  r.order,
  r.team ?? '',
  'WIP',
  '20/12/2026',
  alpha,
  r.client,
  '$500',
  r.amount ?? '$100',
  '30/12/2026 18:00',
  `https://docs.example/${r.order}`,
  WEB,
];
let tab: string[][] = [];
const sheet = (...rows: R[]) => {
  tab = [HEADER, ...rows.map(row)];
};
const headers = findHeaders(HEADER);
const sync = () => {
  if (!headers.ok) throw new Error('headers');
  return syncOrdersFromTab(sourceId, tab, headers.columns, new Date(), true);
};
const ordersOf = (c: string) =>
  prisma.order.findMany({
    where: { project: { clientUserId: c } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      orderKey: true,
      orderNumber: true,
      valueCents: true,
      projectId: true,
      deliveredByTeamId: true,
    },
  });

beforeAll(async () => {
  userId = (
    await prisma.user.create({
      data: {
        employeeId: `KD-${tag}`,
        fullName: 'Nadia Rahman',
        email: `kd-${tag}@example.test`,
        accountStatus: 'ACTIVE',
      },
      select: { id: true },
    })
  ).id;
  let ops = (
    await prisma.orgUnit.findFirst({
      where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' },
      select: { id: true },
    })
  )?.id;
  if (!ops) {
    ops = (
      await prisma.orgUnit.create({
        data: {
          name: `OPERATION ${tag}`,
          type: 'DEPARTMENT',
          departmentKind: 'OPERATION',
        },
        select: { id: true },
      })
    ).id;
    units.push(ops);
  }
  const line = (
    await prisma.orgUnit.create({
      data: { name: WEB, type: 'SERVICE_LINE', parentId: ops },
      select: { id: true },
    })
  ).id;
  units.push(line);
  teamA = (
    await prisma.orgUnit.create({
      data: { name: NAME_A, type: 'TEAM', parentId: line },
      select: { id: true },
    })
  ).id;
  teamB = (
    await prisma.orgUnit.create({
      data: { name: NAME_B, type: 'TEAM', parentId: line },
      select: { id: true },
    })
  ).id;
  units.push(teamA, teamB);
  await prisma.profile.create({ data: { name: alpha } });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: {
        month: new Date(
          Date.UTC(
            2300 + Math.floor(Math.random() * 600),
            Math.floor(Math.random() * 12),
            1,
          ),
        ),
        spreadsheetId: 'x',
        tabName: `kd ${tag}`,
        createdById: userId,
      },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({
    id: sourceId,
    spreadsheetId: 'x',
    tabName: `kd ${tag}`,
  });
  kamSheet.readTab = async () => tab;
});

afterAll(async () => {
  const ids = (
    await prisma.project.findMany({
      where: { clientUserId: { startsWith: `KD${tag}-` } },
      select: { id: true },
    })
  ).map((p) => p.id);
  const orderIds = (
    await prisma.order.findMany({
      where: { projectId: { in: ids } },
      select: { id: true },
    })
  ).map((o) => o.id);
  await prisma.notification.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.auditLog.deleteMany({
    where: { entityId: { in: [...ids, ...orderIds] } },
  });
  await prisma.projectFollower.deleteMany({
    where: { projectId: { in: ids } },
  });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({
    where: { id: { in: ids } },
    data: { currentOrderId: null },
  });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await prisma.profile.deleteMany({ where: { name: alpha } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  for (const id of [...units].reverse())
    await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userId } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('the order key (no database)', () => {
  const key = (orderNumber: string) =>
    orderKeyOf({
      orderNumber,
      clientUserId: 'c',
      profileName: 'p',
      orderDate: null,
    });
  it('"#X", "x" and "X" are one key; a tip keeps its own key', () => {
    expect(
      new Set([key('#fo12ab'), key('fo12ab'), key('FO12AB'), key(' FO 12AB ')]),
    ).toEqual(new Set(['FO12AB']));
    expect(key('#fo12ab_1')).toBe('FO12AB_1');
    expect(tipMainKeyOf('FO12AB_')).toBe('FO12AB');
    expect(tipMainKeyOf('FO12AB_2')).toBe('FO12AB');
    // Tip rule of 2027-01-02: after the first _ only nothing, digits, or tip/tips (+ digits), any case.
    for (const k of ['FO12AB_', 'FO12AB_5', 'FO12AB_tip', 'FO12AB_TIPS2', 'FO12AB_Tip', 'FO12AB_tips', 'FO12AB_TIP12'])
      expect(tipMainKeyOf(key(k))).toBe('FO12AB');
    // Anything else is a normal order.
    for (const k of ['FO12AB_seo', 'FO12AB_cms', 'FO12AB_meta ads', 'FO12AB_G.Ads', 'FO12AB_Shopify', 'FO12AB_BONUS', 'FO12AB_tip2x', 'FO12AB_5a'])
      expect(tipMainKeyOf(key(k))).toBeNull();
    expect(tipMainKeyOf('FO12AB')).toBeNull();
    expect(tipMainKeyOf('c|p|2026-12-01')).toBeNull();
  });

  it('a changed number in the same row of the same tab renames the order, only when the old number is gone', () => {
    const o: ExistingOrder = {
      id: 'o1',
      orderKey: 'FO1',
      orderNumber: 'FO1',
      startDate: null,
      deadlineAt: null,
      valueCents: null,
      instructionUrl: 'https://x',
      deliveredBy: null,
      deliveredByTeamId: null,
      kamStatus: 'WIP',
      opsStage: 'TODO',
      createdAt: new Date(),
      sourceId: 's',
      sheetRow: 2,
    };
    const parsed = {
      orderNumber: 'FO2',
      orderDate: null,
      status: 'WIP',
      deadlineAt: null,
      instructionUrl: 'https://x',
      deliveredBy: null,
      valueCents: BigInt(100),
      totalValueCents: null,
      team: null,
    } as never;
    const rows = [
      {
        row: {
          ...(parsed as object),
          clientUserId: 'c',
          profileName: 'p',
        } as never,
        sheetRow: 2,
      },
    ];
    const plan = planOrders([o], rows, true, { sourceId: 's' });
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates[0].renamed).toMatchObject({
      fromKey: 'FO1',
      toKey: 'FO2',
    });
    // Another tab, or the old number still in the sheet: a new order.
    expect(
      planOrders([o], rows, true, { sourceId: 'other' }).adds,
    ).toHaveLength(1);
    expect(
      planOrders([o], rows, true, {
        sourceId: 's',
        sheetKeys: new Set(['FO1', 'FO2']),
      }).adds,
    ).toHaveLength(1);
  });
});

describe('the repair planner (no database)', () => {
  const at = (iso: string) => new Date(iso);
  const o = (
    id: string,
    projectId: string,
    orderKey: string,
    created: string,
    projectCreated: string,
    team: string | null = 't1',
    value: bigint | null = null,
  ): DedupOrder => ({
    id,
    projectId,
    orderKey,
    orderNumber: orderKey,
    createdAt: at(created),
    sheetRow: 9,
    deliveredByTeamId: team,
    valueCents: value,
    projectCreatedAt: at(projectCreated),
    projectKey: projectId,
  });
  it('keeps the older order or project and lists each pair', () => {
    const plan = planDedup([
      o('a1', 'pA', '#FO7', '2026-12-01', '2026-11-01'),
      o('a2', 'pA', 'FO7', '2026-12-05', '2026-11-01'),
      o('b1', 'pB', 'FO8', '2026-12-01', '2026-11-01'),
      o('c1', 'pC', 'fo8', '2026-12-28', '2026-12-28'),
      o('d1', 'pD', 'c|p|2026-12-01', '2026-12-01', '2026-11-01'),
      o('e1', 'pE', 'c|p|2026-12-01', '2026-12-02', '2026-11-02'),
    ]);
    expect(
      plan.pairs.map((p) => [p.key, p.kind, p.keep.orderId, p.drop.orderId]),
    ).toEqual([
      ['FO7', 'order', 'a1', 'a2'],
      ['FO8', 'project', 'b1', 'c1'],
    ]);
    expect(plan.keyFixes).toEqual([]);
  });

  it('lists tip orders with both teams and merges only where they match', () => {
    const plan = planDedup([
      o('m1', 'pM', 'FO9', '2026-12-01', '2026-11-01', 't1'),
      o('t1', 'pM', 'FO9_', '2026-12-02', '2026-11-01', 't1', BigInt(500)),
      o('m2', 'pN', 'FO10', '2026-12-01', '2026-11-01', 't1'),
      o('t2', 'pX', 'FO10_1', '2026-12-02', '2026-11-03', 't2'),
      o('n1', 'pY', 'fo11_tips', '2026-12-02', '2026-11-03', 't2'),
      o('t3', 'pM', 'FO9_Tip', '2026-12-03', '2026-11-01', null),
      o('m4', 'pZ', 'FO12', '2026-12-01', '2026-11-01', 't1'),
      // Tip rule of 2027-01-02: _META is a normal order, not a tip.
      o('t4', 'pW', 'FO12_META', '2026-12-02', '2026-11-03', 't2'),
    ]);
    expect(
      plan.tips.map((t) => [
        t.tipKey,
        t.mainKey,
        t.sameProject,
        t.merge,
        t.tip.teamId,
        t.main.teamId,
      ]),
    ).toEqual([
      ['FO10_1', 'FO10', false, false, 't2', 't1'],
      ['FO9_', 'FO9', true, true, 't1', 't1'],
      ['FO9_TIP', 'FO9', true, true, null, 't1'],
    ]);
    expect(plan.tips.find((t) => t.tipKey === 'FO9_')?.amountCents).toBe(
      BigInt(500),
    );
    expect(plan.keyFixes).toEqual([
      { orderId: 'n1', from: 'fo11_tips', to: 'FO11_TIPS' },
    ]);
  });
});

describe('the KAM sync (ADR 0143)', () => {
  it('"#X", "x" and "X" are one order; the number is shown as the sheet has it', async () => {
    const c = client(1);
    sheet({ order: `#${num(10).toLowerCase()}`, client: c, team: NAME_A });
    expect(await autoImportNew()).toMatchObject({ created: 1 });
    sheet({ order: num(10).toLowerCase(), client: c, team: NAME_A });
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    sheet({ order: num(10), client: c, team: NAME_A });
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    await sync();
    expect((await ordersOf(c)).map((x) => [x.orderKey, x.orderNumber])).toEqual(
      [[num(10), num(10)]],
    );
  });

  it('a changed number in the same row updates the order instead of adding one', async () => {
    const c = client(2);
    sheet({ order: num(20), client: c, team: NAME_A });
    await autoImportNew();
    const [before] = await ordersOf(c);
    sheet({ order: num(21), client: c, team: NAME_A });
    const first = await autoImportNew();
    if (first.status !== 'done') throw new Error('not done');
    expect(first).toMatchObject({ created: 0, joined: 0 });
    expect(first.skipped.find((s) => s.key.includes(num(21)))?.reason).toBe(
      RENUMBERED,
    );
    await sync();
    const after = await ordersOf(c);
    expect(after.map((x) => [x.id, x.orderKey, x.orderNumber])).toEqual([
      [before.id, num(21), num(21)],
    ]);
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    expect(await ordersOf(c)).toHaveLength(1);
  });

  it('the same number under a changed client raises a sync issue instead of a new project', async () => {
    const c = client(3);
    sheet({ order: num(30), client: c, team: NAME_A });
    await autoImportNew();
    const moved = client(4);
    sheet({ order: `#${num(30)}`, client: moved, team: NAME_A });
    const out = await autoImportNew();
    expect(out).toMatchObject({ created: 0, joined: 0 });
    expect(await prisma.project.count({ where: { clientUserId: moved } })).toBe(
      0,
    );
    const issue = await prisma.syncIssue.findFirstOrThrow({
      where: { sourceId, sheetRow: 2, reason: 'DUPLICATE_ORDER_NUMBER' },
    });
    expect(issue).toMatchObject({
      orderNumber: `#${num(30)}`,
      resolvedAt: null,
    });
    expect(issue.detail).toContain(c);
  });
});

describe('tip rows (ADR 0143)', () => {
  it('same team or blank: the tip is added to the main order, edited and removed by its own amount; no order is made', async () => {
    const c = client(5);
    sheet({ order: num(50), client: c, team: NAME_A, amount: '$100' });
    await autoImportNew();
    const [main] = await ordersOf(c);
    expect(main.valueCents).toBe(BigInt(10000));
    const noticesBefore = await prisma.notification.count({
      where: { projectId: main.projectId },
    });
    sheet(
      { order: num(50), client: c, team: NAME_A, amount: '$100' },
      { order: `${num(50)}_1`, client: c, amount: '$20' },
      { order: `${num(50)}_2`, client: c, team: NAME_A, amount: '$5' },
    );
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    await sync();
    let orders = await ordersOf(c);
    expect(orders.map((x) => [x.orderKey, x.valueCents])).toEqual([
      [num(50), BigInt(12500)],
    ]);
    const lines = await prisma.workEvent.findMany({
      where: { orderId: main.id, type: 'AMOUNT_ADDED' },
      select: { meta: true },
    });
    expect(lines.map((l) => (l.meta as { line: string }).line).sort()).toEqual([
      'Tip added: $20.00',
      'Tip added: $5.00',
    ]);
    expect(await prisma.ticket.count({ where: { orderId: main.id } })).toBe(0);
    // Editing a tip moves only its amount; the main row's own amount still follows the sheet.
    sheet(
      { order: num(50), client: c, team: NAME_A, amount: '$150' },
      { order: `${num(50)}_1`, client: c, amount: '$35' },
      { order: `${num(50)}_2`, client: c, team: NAME_A, amount: '$5' },
    );
    await sync();
    orders = await ordersOf(c);
    expect(orders.map((x) => x.valueCents)).toEqual([BigInt(19000)]);
    // Removing a tip row takes back only its amount.
    sheet(
      { order: num(50), client: c, team: NAME_A, amount: '$150' },
      { order: `${num(50)}_2`, client: c, team: NAME_A, amount: '$5' },
    );
    await sync();
    expect((await ordersOf(c)).map((x) => x.valueCents)).toEqual([
      BigInt(15500),
    ]);
    expect(
      await prisma.orderTip.findMany({
        where: { orderId: main.id },
        select: { tipKey: true },
      }),
    ).toEqual([{ tipKey: `${num(50)}_2` }]);
    expect(
      await prisma.notification.count({ where: { projectId: main.projectId } }),
    ).toBe(noticesBefore);
  });

  it('_Tip, _tips, _TIP2 and _1 with the same team join the main order; _META with another team stays its own order', async () => {
    const c = client(10);
    sheet({ order: num(55), client: c, team: NAME_A, amount: '$100' });
    await autoImportNew();
    sheet(
      { order: num(55), client: c, team: NAME_A, amount: '$100' },
      { order: `${num(55)}_Tip`, client: c, team: NAME_A, amount: '$1' },
      { order: `${num(55)}_tips`, client: c, team: NAME_A, amount: '$2' },
      { order: `${num(55)}_TIP2`, client: c, team: NAME_A, amount: '$3' },
      { order: `${num(55)}_1`, client: c, team: NAME_A, amount: '$4' },
      { order: `${num(55)}_META`, client: c, team: NAME_B, amount: '$50' },
    );
    expect(await autoImportNew()).toMatchObject({ created: 1 });
    await sync();
    const orders = await ordersOf(c);
    expect(
      orders.map((x) => [x.orderKey, x.deliveredByTeamId, x.valueCents]),
    ).toEqual([
      [num(55), teamA, BigInt(11000)],
      [`${num(55)}_META`, teamB, BigInt(5000)],
    ]);
  });

  it('a different team: a new order for that team', async () => {
    const c = client(6);
    sheet({ order: num(60), client: c, team: NAME_A });
    await autoImportNew();
    sheet(
      { order: num(60), client: c, team: NAME_A },
      { order: `${num(60)}_`, client: c, team: NAME_B, amount: '$40' },
    );
    expect(await autoImportNew()).toMatchObject({ created: 1 });
    await sync();
    const orders = await ordersOf(c);
    expect(
      orders.map((x) => [x.orderKey, x.deliveredByTeamId, x.valueCents]),
    ).toEqual([
      [num(60), teamA, BigInt(10000)],
      [`${num(60)}_`, teamB, BigInt(4000)],
    ]);
  });

  it('tip rule of 2027-01-02: _seo, _meta ads and _Shopify with the same team are their own orders, not tips', async () => {
    const c = client(11);
    sheet({ order: num(57), client: c, team: NAME_A, amount: '$100' });
    await autoImportNew();
    sheet(
      { order: num(57), client: c, team: NAME_A, amount: '$100' },
      { order: `${num(57)}_seo`, client: c, team: NAME_A, amount: '$30' },
      { order: `${num(57)}_meta ads`, client: c, team: NAME_A, amount: '$20' },
      { order: `${num(57)}_Shopify`, client: c, team: NAME_A, amount: '$10' },
      { order: `${num(57)}_5`, client: c, team: NAME_A, amount: '$5' },
    );
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 3 });
    await sync();
    const orders = await ordersOf(c);
    expect(orders.map((x) => [x.orderKey, x.valueCents]).sort()).toEqual(
      [
        [num(57), BigInt(10500)],
        [`${num(57)}_METAADS`, BigInt(2000)],
        [`${num(57)}_SEO`, BigInt(3000)],
        [`${num(57)}_SHOPIFY`, BigInt(1000)],
      ].sort(),
    );
  });

  it('a project from an earlier tab, marked Delivered, follows its new open order: status and current order', async () => {
    const c = client(13);
    sheet({ order: num(59), client: c, team: NAME_A });
    await autoImportNew();
    const [first] = await ordersOf(c);
    const older = await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(1990 + Math.floor(Math.random() * 30), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `kd old ${tag}`, createdById: userId } });
    // As evilkam was: last month's project, Delivered, with its delivered order on the old tab.
    await prisma.order.update({ where: { id: first.id }, data: { kamStatus: 'DELIVERED', sourceId: older.id } });
    await prisma.project.update({ where: { id: first.projectId }, data: { status: 'DELIVERED', sourceId: older.id, sheetRow: 7 } });
    sheet({ order: num(591), client: c, team: NAME_A });
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 1 });
    await sync();
    const p = await prisma.project.findUniqueOrThrow({ where: { id: first.projectId }, select: { status: true, sourceId: true, sheetRow: true, currentOrder: { select: { orderKey: true } } } });
    // This file's tab is not the Current one, so the project does not move tabs (only ever to the Current tab; see
    // tests/sync/project-follows-order.test.ts). Status and current order follow the new order.
    expect(p).toEqual({ status: 'WIP', sourceId: older.id, sheetRow: 7, currentOrder: { orderKey: num(591) } });
    await prisma.project.update({ where: { id: first.projectId }, data: { sourceId } });
    await prisma.order.update({ where: { id: first.id }, data: { sourceId } });
    await prisma.sheetSource.delete({ where: { id: older.id } });
  });

  it('a tip stored before the new rule whose number is now a normal order comes off the main order; its old sync issue closes', async () => {
    const c = client(12);
    sheet({ order: num(58), client: c, team: NAME_A, amount: '$100' });
    await autoImportNew();
    const [main] = await ordersOf(c);
    // As FO73185C504C7_graphics: stored as a $7 tip of the main order, from another tab.
    await prisma.order.update({ where: { id: main.id }, data: { valueCents: BigInt(10700) } });
    const old = await prisma.orderTip.create({ data: { orderId: main.id, tipKey: `${num(58)}_GRAPHICS`, orderNumber: `${num(58)}_graphics`, amountCents: BigInt(700), sourceId: null, sheetRow: 9 } });
    await prisma.syncIssue.create({ data: { sourceId, sheetRow: 40, reason: 'BAD_VALUE', orderNumber: `${num(99)}_cms`, detail: `${TIP_NO_MAIN} (${num(99)})`, rawRow: { cells: [] } } });
    sheet({ order: num(58), client: c, team: NAME_A, amount: '$100' }, { order: `${num(58)}_graphics`, client: c, team: NAME_A, amount: '$7' });
    expect(await autoImportNew()).toMatchObject({ joined: 1 });
    await sync();
    expect(await prisma.orderTip.findUnique({ where: { id: old.id } })).toBeNull();
    // Counted once: $100 on the main order, $7 on its own order.
    expect((await ordersOf(c)).map((x) => [x.orderKey, x.valueCents])).toEqual([[num(58), BigInt(10000)], [`${num(58)}_GRAPHICS`, BigInt(700)]]);
    const issue = await prisma.syncIssue.findFirstOrThrow({ where: { sourceId, sheetRow: 40, reason: 'BAD_VALUE' } });
    expect(issue.resolvedAt).not.toBeNull();
  });

  it('no main order: nothing is made and a sync issue says so', async () => {
    const c = client(7);
    sheet({ order: `${num(70)}_1`, client: c, team: NAME_A, amount: '$30' });
    const out = await autoImportNew();
    expect(out).toMatchObject({ created: 0, joined: 0 });
    if (out.status !== 'done') throw new Error('not done');
    expect(out.skipped.map((s) => s.reason)).toEqual([
      `${TIP_NO_MAIN} (${num(70)})`,
    ]);
    await sync();
    expect(await prisma.project.count({ where: { clientUserId: c } })).toBe(0);
    const issue = await prisma.syncIssue.findFirstOrThrow({
      where: { sourceId, sheetRow: 2, reason: 'BAD_VALUE' },
    });
    expect(issue.detail).toBe(`${TIP_NO_MAIN} (${num(70)})`);
  });
});

describe('the repair (one transaction per pair)', () => {
  const project = (c: string, created: Date) =>
    prisma.project.create({
      data: {
        clientUserId: c,
        profileName: alpha,
        projectKey: `${c.toLowerCase()}|${alpha}`,
        name: c,
        status: 'WIP',
        rowHash: 'x',
        lastSyncedAt: created,
        createdAt: created,
        teamId: teamA,
      },
      select: { id: true },
    });
  const order = (
    projectId: string,
    orderKey: string,
    created: Date,
    valueCents: bigint | null = null,
  ) =>
    prisma.order.create({
      data: {
        projectId,
        orderKey,
        orderNumber: orderKey,
        kamStatus: 'WIP',
        createdAt: created,
        deliveredByTeamId: teamA,
        valueCents,
      },
      select: { id: true },
    });

  it('moves the newer project and order onto the older one, then deletes them, and writes the audit log', async () => {
    const older = await project(client(8), new Date('2026-11-01T00:00:00Z'));
    const newer = await project(client(9), new Date('2026-12-28T00:00:00Z'));
    const keep = await order(
      older.id,
      num(80),
      new Date('2026-11-01T00:00:00Z'),
    );
    const drop = await order(
      newer.id,
      `#${num(80)}`,
      new Date('2026-12-28T00:00:00Z'),
      BigInt(700),
    );
    const other = await order(
      newer.id,
      num(81),
      new Date('2026-12-28T00:00:00Z'),
    );
    await prisma.workItem.create({
      data: {
        projectId: newer.id,
        orderId: drop.id,
        kind: 'QUICK_UPDATE',
        fromSide: 'OPERATION',
        body: 'Homepage draft is ready',
        createdById: userId,
      },
    });
    await prisma.workEvent.create({
      data: { projectId: newer.id, orderId: drop.id, type: 'POSTED', meta: {} },
    });
    await prisma.projectFollower.create({
      data: { projectId: newer.id, userId },
    });
    await prisma.projectFollower.create({
      data: { projectId: older.id, userId },
    });

    const plan = planDedup([
      {
        id: keep.id,
        projectId: older.id,
        orderKey: num(80),
        orderNumber: num(80),
        createdAt: new Date('2026-11-01T00:00:00Z'),
        sheetRow: null,
        deliveredByTeamId: teamA,
        valueCents: null,
        projectCreatedAt: new Date('2026-11-01T00:00:00Z'),
        projectKey: '',
      },
      {
        id: drop.id,
        projectId: newer.id,
        orderKey: `#${num(80)}`,
        orderNumber: null,
        createdAt: new Date('2026-12-28T00:00:00Z'),
        sheetRow: null,
        deliveredByTeamId: teamA,
        valueCents: BigInt(700),
        projectCreatedAt: new Date('2026-12-28T00:00:00Z'),
        projectKey: '',
      },
    ]);
    expect(plan.pairs).toHaveLength(1);
    await prisma.$transaction((tx) => applyPair(tx, plan.pairs[0]), {
      timeout: 60_000,
      maxWait: 30_000,
    });

    expect(
      await prisma.project.findUnique({ where: { id: newer.id } }),
    ).toBeNull();
    expect(
      await prisma.order.findUnique({ where: { id: drop.id } }),
    ).toBeNull();
    expect(
      await prisma.order.findUniqueOrThrow({
        where: { id: keep.id },
        select: { projectId: true, valueCents: true, orderKey: true },
      }),
    ).toEqual({
      projectId: older.id,
      valueCents: BigInt(700),
      orderKey: num(80),
    });
    expect(
      (
        await prisma.order.findUniqueOrThrow({
          where: { id: other.id },
          select: { projectId: true },
        })
      ).projectId,
    ).toBe(older.id);
    expect(
      await prisma.workItem.findMany({
        where: { orderId: keep.id },
        select: { projectId: true, body: true },
      }),
    ).toEqual([{ projectId: older.id, body: 'Homepage draft is ready' }]);
    expect(
      await prisma.workEvent.count({
        where: { orderId: keep.id, projectId: older.id, type: 'POSTED' },
      }),
    ).toBe(1);
    expect(
      await prisma.projectFollower.count({ where: { projectId: older.id } }),
    ).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'PROJECT', entityId: older.id },
      select: { meta: true },
    });
    expect(audit.meta).toMatchObject({
      kind: 'KAM_DEDUP_MERGE',
      removedProjectId: newer.id,
      removedOrderId: drop.id,
    });

    // A tip order of the same team joins its main order as a tip.
    const tip = await order(
      older.id,
      `${num(81)}_1`,
      new Date('2026-12-29T00:00:00Z'),
      BigInt(1500),
    );
    await prisma.order.update({
      where: { id: other.id },
      data: { valueCents: BigInt(10000) },
    });
    const tipPlan = planDedup([
      {
        id: other.id,
        projectId: older.id,
        orderKey: num(81),
        orderNumber: num(81),
        createdAt: new Date('2026-12-28T00:00:00Z'),
        sheetRow: null,
        deliveredByTeamId: teamA,
        valueCents: BigInt(10000),
        projectCreatedAt: new Date('2026-11-01T00:00:00Z'),
        projectKey: '',
      },
      {
        id: tip.id,
        projectId: older.id,
        orderKey: `${num(81)}_1`,
        orderNumber: null,
        createdAt: new Date('2026-12-29T00:00:00Z'),
        sheetRow: null,
        deliveredByTeamId: teamA,
        valueCents: BigInt(1500),
        projectCreatedAt: new Date('2026-11-01T00:00:00Z'),
        projectKey: '',
      },
    ]);
    await prisma.$transaction((tx) => applyTip(tx, tipPlan.tips[0]), {
      timeout: 60_000,
      maxWait: 30_000,
    });
    expect(await prisma.order.findUnique({ where: { id: tip.id } })).toBeNull();
    expect(
      (
        await prisma.order.findUniqueOrThrow({
          where: { id: other.id },
          select: { valueCents: true },
        })
      ).valueCents,
    ).toBe(BigInt(11500));
    expect(
      await prisma.orderTip.findMany({
        where: { orderId: other.id },
        select: { tipKey: true, amountCents: true },
      }),
    ).toEqual([{ tipKey: `${num(81)}_1`, amountCents: BigInt(1500) }]);
  });
});
