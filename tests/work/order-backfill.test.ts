import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/client';
import { backfillOrders } from '../../scripts/backfill-orders';
import { findHeaders } from '../../src/lib/google/headers';
import { refreshMirror } from '../../src/modules/Sync/kam.mirror';
import { projectKeyOf } from '../../src/modules/Sync/project.name';
import { mergePhases, orderKeyOf, pickCurrentOrder, type PhaseRow } from '../../src/modules/Work/work.orders';
import { createTestPrisma } from '../helpers/db';

// T-269 / ADR 0060 §2: one order per existing project; items, events and project meetings point at it.

const prisma = createTestPrisma() as unknown as PrismaClient;
const tag = randomUUID().slice(0, 8);
const startedAt = new Date();
let userId = '';
let sourceId = '';
const profile = `ob_${tag}`;
const client = (n: number) => `OB${tag}-${n}`;
const ids: Record<string, string> = {};

const phase = (over: Partial<PhaseRow>): PhaseRow => ({
  sheetRow: 2,
  orderNumber: 'O',
  orderDate: null,
  status: 'WIP',
  deadlineAt: null,
  instructionUrl: null,
  deliveredBy: null,
  valueCents: null,
  ...over,
});

describe('order key and phases', () => {
  it('uses the Order Number, or client|profile|Incoming Date when blank', () => {
    expect(orderKeyOf({ orderNumber: ' FO1 ', clientUserId: 'c', profileName: 'p', orderDate: null })).toBe('FO1');
    expect(orderKeyOf({ orderNumber: '', clientUserId: 'c', profileName: 'p', orderDate: new Date('2026-11-20') })).toBe('c|p|2026-11-20');
  });

  it('takes status, dates and sheet from the latest Incoming Date and sums Delivered Amount', () => {
    const m = mergePhases([
      phase({ sheetRow: 5, orderDate: new Date('2026-11-15'), status: 'DELIVERED', valueCents: 5000n, instructionUrl: 'b', deadlineAt: new Date('2026-11-20T12:00:00Z') }),
      phase({ sheetRow: 2, orderDate: new Date('2026-11-01'), status: 'WIP', valueCents: 10000n, instructionUrl: 'a' }),
      phase({ sheetRow: 9, orderDate: null, status: 'NRA', valueCents: null }),
    ]);
    expect(m).toMatchObject({ status: 'DELIVERED', startDate: new Date('2026-11-15'), instructionUrl: 'b', valueCents: 15000n, deadlineAt: new Date('2026-11-20T12:00:00Z') });
    expect(m.latest.sheetRow).toBe(5);
    // A tie goes to the later sheet row; no amount at all stays null.
    expect(mergePhases([phase({ sheetRow: 3, orderDate: new Date('2026-11-01') }), phase({ sheetRow: 4, orderDate: new Date('2026-11-01') })]).latest.sheetRow).toBe(4);
    expect(mergePhases([phase({})]).valueCents).toBeNull();
  });

  it('the current order is the newest open one, else the newest', () => {
    const o = (id: string, kamStatus: string, start: string | null, created = '2026-11-01') => ({ id, kamStatus, startDate: start ? new Date(start) : null, createdAt: new Date(created) });
    expect(pickCurrentOrder([o('a', 'WIP', '2026-11-01'), o('b', 'DELIVERED', '2026-11-10'), o('c', 'REVISION', '2026-11-05')])?.id).toBe('c');
    expect(pickCurrentOrder([o('a', 'DELIVERED', '2026-11-01'), o('b', 'CANCELLED', '2026-11-10')])?.id).toBe('b');
    expect(pickCurrentOrder([o('a', 'WIP', null, '2026-11-01'), o('b', 'WIP', null, '2026-11-02')])?.id).toBe('b');
    expect(pickCurrentOrder([])).toBeNull();
  });
});

const HEADER = ['Order Number', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet', 'Delivered By'];

const project = (n: number, over: Record<string, unknown> = {}) =>
  prisma.project.create({
    data: {
      projectKey: projectKeyOf(client(n), profile),
      clientUserId: client(n),
      profileName: profile,
      orderNumber: `OB-${tag}-${n}`,
      orderDate: new Date('2026-11-20'),
      valueCents: 7000n,
      instructionUrl: 'https://docs.example/own',
      rowHash: 'h',
      status: 'WIP',
      sourceId,
      sheetRow: 40 + n,
      lastSyncedAt: new Date(),
      ...over,
    },
    select: { id: true },
  });

const history = async (projectId: string) => {
  await prisma.workItem.createMany({
    data: [
      { projectId, kind: 'QUICK_UPDATE', fromSide: 'SALES', createdById: userId },
      { projectId, kind: 'WORK_UPDATE', fromSide: 'OPERATION', createdById: userId, status: 'NEW' },
    ],
  });
  await prisma.workEvent.create({ data: { projectId, type: 'POSTED' } });
  await prisma.updateMeeting.create({ data: { projectId, scheduledAt: new Date(), createdById: userId } });
};

const scope = () => Object.values(ids);
const ordersOf = (projectId: string) => prisma.order.findMany({ where: { projectId } });
const nullCounts = async () => ({
  items: await prisma.workItem.count({ where: { projectId: { in: scope() }, orderId: null } }),
  events: await prisma.workEvent.count({ where: { projectId: { in: scope() }, orderId: null } }),
  meetings: await prisma.updateMeeting.count({ where: { projectId: { in: scope() }, orderId: null } }),
});
const auditRows = () =>
  prisma.auditLog.count({ where: { entity: 'ORDER', entityId: 'backfill', createdAt: { gte: startedAt }, meta: { path: ['scoped'], equals: true } } });

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `OB-${tag}`, fullName: 'OB', email: `ob-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ob ${tag}`, createdById: userId },
      select: { id: true },
    })
  ).id;
  ids.mirror = (await project(1)).id;
  ids.gone = (await project(2)).id;
  ids.portal = (await project(3, { orderNumber: null, origin: 'PORTAL', sourceId: null, sheetRow: null })).id;
  ids.fails = (await project(4)).id;
  for (const id of scope()) await history(id);

  // Project 1 has two phases of its Order Number in the mirror; project 2's row is gone.
  const tab = [
    HEADER,
    [`OB-${tag}-1`, 'WIP', '01/11/2026', profile, client(1), '$100', '05/11/2026 18:00', 'https://docs.example/a', 'Squad'],
    [`OB-${tag}-1`, 'Delivered', '15/11/2026', profile, client(1), '$50.50', '26/11/2026 18:30', 'https://docs.example/b', 'Squad'],
    [`OB-${tag}-4`, 'WIP', '10/11/2026', profile, client(4), '$10', '', 'https://docs.example/d', ''],
  ];
  const h = findHeaders(tab[0]);
  if (!h.ok) throw new Error('headers');
  await prisma.$transaction((tx) => refreshMirror(tx, sourceId, tab, h.columns, new Date()));
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: 'backfill', createdAt: { gte: startedAt }, meta: { path: ['scoped'], equals: true } } });
  await prisma.project.deleteMany({ where: { id: { in: scope() } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('backfill', () => {
  it('a dry run writes nothing and counts what a real run would do', async () => {
    const counts = await backfillOrders(prisma, { dryRun: true, projectIds: scope() });
    expect(counts).toMatchObject({ projects: 4, ordersCreated: 4, fromMirror: 2, fromProject: 2, fallbackKey: 1, itemsSet: 8, eventsSet: 4, meetingsSet: 4, failed: 0 });
    expect(await prisma.order.count({ where: { projectId: { in: scope() } } })).toBe(0);
    expect(await nullCounts()).toEqual({ items: 8, events: 4, meetings: 4 });
    expect(await auditRows()).toBe(0);
  });

  it('creates one order per project; one failing project rolls back alone; counts match the rows written', async () => {
    const counts = await backfillOrders(prisma, {
      projectIds: scope(),
      beforeCommit: (id) => {
        if (id === ids.fails) throw new Error('forced failure');
      },
    });
    expect(counts).toMatchObject({ projects: 4, ordersCreated: 3, fromMirror: 1, fromProject: 2, fallbackKey: 1, itemsSet: 6, eventsSet: 3, meetingsSet: 3, failed: 1 });

    // Phases make one order: status, dates and sheet from the latest row, value summed.
    const [m] = await ordersOf(ids.mirror);
    expect(m).toMatchObject({
      orderKey: `OB-${tag.toUpperCase()}-1`,
      orderNumber: `OB-${tag}-1`,
      kamStatus: 'DELIVERED',
      opsStage: 'DONE',
      startDate: new Date('2026-11-15'),
      deadlineAt: new Date('2026-11-26T12:30:00Z'),
      valueCents: 15050n,
      instructionUrl: 'https://docs.example/b',
      sheetRow: 3,
      sourceId,
      assigneeId: null,
      priority: 'MEDIUM',
    });
    // Row gone: from the project's own fields.
    const [g] = await ordersOf(ids.gone);
    expect(g).toMatchObject({ orderKey: `OB-${tag.toUpperCase()}-2`, kamStatus: 'WIP', opsStage: 'TODO', valueCents: 7000n, instructionUrl: 'https://docs.example/own', sheetRow: 42 });
    const [pt] = await ordersOf(ids.portal);
    expect(pt).toMatchObject({ orderKey: `${client(3)}|${profile}|2026-11-20`, orderNumber: null });

    for (const id of [ids.mirror, ids.gone, ids.portal]) {
      const [o] = await ordersOf(id);
      expect((await prisma.project.findUniqueOrThrow({ where: { id } })).currentOrderId).toBe(o.id);
      expect(await prisma.workItem.count({ where: { projectId: id, orderId: o.id } })).toBe(2);
      expect(await prisma.workEvent.count({ where: { projectId: id, orderId: o.id } })).toBe(1);
      expect(await prisma.updateMeeting.count({ where: { projectId: id, orderId: o.id } })).toBe(1);
    }
    // The failed project has nothing: no order, no current order, no orderId.
    expect(await ordersOf(ids.fails)).toHaveLength(0);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: ids.fails } })).currentOrderId).toBeNull();
    expect(await nullCounts()).toEqual({ items: 2, events: 1, meetings: 1 });
    expect(await auditRows()).toBe(1);
  });

  it('the next run does only what is left, and a run after that is a no-op', async () => {
    const next = await backfillOrders(prisma, { projectIds: scope() });
    expect(next).toMatchObject({ ordersCreated: 1, alreadyHadOrder: 3, itemsSet: 2, eventsSet: 1, meetingsSet: 1, failed: 0 });
    expect(await nullCounts()).toEqual({ items: 0, events: 0, meetings: 0 });

    const before = await prisma.order.findMany({ where: { projectId: { in: scope() } }, orderBy: { id: 'asc' } });
    const again = await backfillOrders(prisma, { projectIds: scope() });
    expect(again).toMatchObject({ ordersCreated: 0, alreadyHadOrder: 4, projectsFixedUp: 0, itemsSet: 0, eventsSet: 0, meetingsSet: 0, failed: 0 });
    expect(await prisma.order.findMany({ where: { projectId: { in: scope() } }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await auditRows()).toBe(2);
  });

  it('rows written after the backfill get their order from the insert trigger; a rerun adds nothing', async () => {
    // Since migration 20261207130000_order_id_default a trigger sets orderId to the project's current order on insert.
    const item = await prisma.workItem.create({ data: { projectId: ids.gone, kind: 'QUICK_UPDATE', fromSide: 'SALES', createdById: userId } });
    expect(item.orderId).not.toBeNull();
    const counts = await backfillOrders(prisma, { projectIds: scope() });
    expect(counts).toMatchObject({ ordersCreated: 0, projectsFixedUp: 0, itemsSet: 0 });
    expect(await nullCounts()).toEqual({ items: 0, events: 0, meetings: 0 });
  });
});
