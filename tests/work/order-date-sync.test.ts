import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-271 / ADR 0060 §3.3: the job and "Sync from KAM" move an order's status, start date and deadline with KAM, with
// a log line for each date change; value, sheet and Delivered By are filled only when empty.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { findHeaders } from '../../src/lib/google/headers';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';
import { kamSheet } from '../../src/modules/Work/work.kamImport';
import { syncOrdersFromTab } from '../../src/modules/Work/work.orderSync';
import { openOrderTicket } from '../../src/modules/Ticket/ticket.service';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
let sales = '';
const holdShifts: string[] = [];
let admin = '';
const units: string[] = [];
let sourceId = '';
const squadName = `OD Squad ${tag}`;
const alpha = `od_${tag}_alpha`;
const client = (n: number) => `OD${tag}-${n}`;
const num = (n: number) => `OD-${tag.toUpperCase()}-${n}`; // ADR 0143: order keys are upper case

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet'];
type R = { order: string; client: string; status?: string; date?: string; amount?: string; deadline?: string; sheet?: string };
const row = (r: R) => [
  r.order,
  `${squadName} | Rifat`,
  r.status ?? 'WIP',
  r.date ?? '13/12/2026',
  alpha,
  r.client,
  '$500',
  r.amount ?? '$100',
  r.deadline ?? '20/12/2026 18:00',
  r.sheet ?? 'https://docs.example/brief',
];
let tab: string[][] = [];
const columns = () => {
  const h = findHeaders(tab[0]);
  if (!h.ok) throw new Error('headers');
  return h.columns;
};
const run = (rows: R[]) => {
  tab = [HEADER, ...rows.map(row)];
  return syncOrdersFromTab(sourceId, tab, columns(), new Date());
};
const dateLines = (projectId: string) => prisma.workEvent.findMany({ where: { projectId, type: 'ORDER_DATE_CHANGED' }, orderBy: { id: 'asc' } });
const orderOf = async (projectId: string, key: string) => prisma.order.findUniqueOrThrow({ where: { projectId_orderKey: { projectId, orderKey: key } } });

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

/** Imports the project from one row: it starts with one order, as in production. */
const imported = async (r: R) => {
  tab = [HEADER, row(r)];
  const res = await request(app).post('/api/v1/work/kam-import').set(auth(sales)).send({ clientUserId: r.client, profileName: alpha });
  expect(res.status).toBe(201);
  return (await prisma.project.findFirst({ where: { clientUserId: r.client } }))!;
};

beforeAll(async () => {
  const mk = (n: string, over: Record<string, unknown> = {}) =>
    prisma.user.create({ data: { employeeId: `OD-${tag}-${n}`, fullName: n, email: `od-${tag}-${n.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });
  sales = (await mk('Sales')).id;
  admin = (await mk('Admin', { systemRole: 'SUPER_ADMIN' })).id;
  const opsLine = await unit(`OD ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  await unit(squadName, 'TEAM', opsLine);
  const salesLine = await unit(`OD sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const team = await unit(`OD sales ${tag}`, 'TEAM', salesLine);
  await prisma.membership.create({ data: { userId: sales, unitId: team } });
  const profileId = (await prisma.profile.create({ data: { name: alpha, salesTeamId: team }, select: { id: true } })).id;
  // T-334 / ADR 0071 §6: a Sales member opens and syncs only the projects of the profiles they hold now.
  holdShifts.push(await holdProfile(prisma, sales, profileId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `od ${tag}`, createdById: admin },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `od ${tag}` });
  kamSheet.readTab = async () => tab;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OD-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `OD${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: orderIds } } });
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: userIds } }, { projectId: { in: ids } }] } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.profile.deleteMany({ where: { name: { startsWith: `od_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('dates from KAM', () => {
  it('a deadline change updates the order and writes one line; the same run again writes none', async () => {
    const c = client(1);
    const p = await imported({ order: num(1), client: c });
    const before = await orderOf(p.id, num(1));
    expect(await run([{ order: num(1), client: c, deadline: '22/12/2026 18:00' }])).toMatchObject({ datesChanged: 1, added: 0 });
    const after = await orderOf(p.id, num(1));
    expect(after.deadlineAt?.toISOString()).toBe('2026-12-22T12:00:00.000Z');
    const lines = await dateLines(p.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ orderId: after.id, actorId: null });
    expect(lines[0].meta).toEqual({ orderId: after.id, orderNumber: num(1), field: 'deadlineAt', from: before.deadlineAt!.toISOString(), to: '2026-12-22T12:00:00.000Z' });

    expect(await run([{ order: num(1), client: c, deadline: '22/12/2026 18:00' }])).toMatchObject({ datesChanged: 0 });
    expect(await dateLines(p.id)).toHaveLength(1);
  });

  it('a start date change writes its own line', async () => {
    const c = client(2);
    const p = await imported({ order: num(2), client: c });
    await run([{ order: num(2), client: c, date: '14/12/2026' }]);
    const lines = await dateLines(p.id);
    expect(lines.map((l) => l.meta)).toEqual([expect.objectContaining({ field: 'startDate', from: '2026-12-13T00:00:00.000Z', to: '2026-12-14T00:00:00.000Z' })]);
    expect((await orderOf(p.id, num(2))).startDate?.toISOString().slice(0, 10)).toBe('2026-12-14');
  });

  it('both changed: two lines', async () => {
    const c = client(3);
    const p = await imported({ order: num(3), client: c });
    await run([{ order: num(3), client: c, date: '15/12/2026', deadline: '15/12/2026 09:00' }]);
    expect((await dateLines(p.id)).map((l) => (l.meta as { field: string }).field).sort()).toEqual(['deadlineAt', 'startDate']);
  });

  it('no change or a blank or unreadable date writes nothing and keeps the old value', async () => {
    const c = client(4);
    const p = await imported({ order: num(4), client: c });
    const before = await orderOf(p.id, num(4));
    expect(await run([{ order: num(4), client: c }])).toMatchObject({ datesChanged: 0, statusChanged: 0, filled: 0 });
    await run([{ order: num(4), client: c, deadline: '', date: '' }]);
    await run([{ order: num(4), client: c, deadline: 'soon' }]);
    expect(await dateLines(p.id)).toHaveLength(0);
    const after = await orderOf(p.id, num(4));
    expect(after.deadlineAt?.getTime()).toBe(before.deadlineAt?.getTime());
    expect(after.startDate?.getTime()).toBe(before.startDate?.getTime());
  });
});

describe('fill-empty rule', () => {
  it('ADR 0083 / ADR 0120: a changed amount and a changed sheet link follow the sheet; words never replace a link', async () => {
    const c = client(5);
    const p = await imported({ order: num(5), client: c, amount: '$100', sheet: 'https://docs.example/one' });
    await run([{ order: num(5), client: c, amount: '$999', sheet: 'https://docs.example/two' }]);
    expect(await orderOf(p.id, num(5))).toMatchObject({ valueCents: BigInt(99900), instructionUrl: 'https://docs.example/two' });
    await run([{ order: num(5), client: c, amount: '$999', sheet: 'see the brief' }]);
    expect(await orderOf(p.id, num(5))).toMatchObject({ instructionUrl: 'https://docs.example/two' });
  });

  it('an empty value and sheet are filled, with no log line; the team is left for a person (ADR 0106)', async () => {
    const c = client(6);
    const p = await imported({ order: num(6), client: c });
    await prisma.order.update({ where: { projectId_orderKey: { projectId: p.id, orderKey: num(6) } }, data: { valueCents: null, instructionUrl: null, deliveredBy: null, deliveredByTeamId: null } });
    expect(await run([{ order: num(6), client: c, amount: '$300', sheet: 'https://docs.example/new' }])).toMatchObject({ filled: 2 });
    const o = await orderOf(p.id, num(6));
    expect(o).toMatchObject({ valueCents: BigInt(30000), instructionUrl: 'https://docs.example/new', deliveredBy: null, deliveredByTeamId: null });
    expect(await dateLines(p.id)).toHaveLength(0);
  });
});

describe('status from KAM', () => {
  it('Delivered closes the order and moves the current order to the open one; one status line', async () => {
    const c = client(7);
    const p = await imported({ order: num(7), client: c, date: '15/11/2026' });
    // A second, newer order comes in by Sync from KAM and becomes current.
    tab = [HEADER, row({ order: num(7), client: c, date: '15/11/2026' }), row({ order: num(8), client: c, date: '21/12/2026' })];
    expect((await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(sales))).status).toBe(200);
    const first = await orderOf(p.id, num(7));
    const second = await orderOf(p.id, num(8));
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).currentOrderId).toBe(second.id);

    // The newer one is delivered: the older open order is current again.
    expect(
      await run([
        { order: num(7), client: c, date: '15/11/2026' },
        { order: num(8), client: c, date: '21/12/2026', status: 'Delivered' },
      ]),
    ).toMatchObject({ statusChanged: 1 });
    expect(await orderOf(p.id, num(8))).toMatchObject({ kamStatus: 'DELIVERED', opsStage: 'DELIVERED' }); // T-325
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).currentOrderId).toBe(first.id);
    const status = await prisma.workEvent.findMany({ where: { projectId: p.id, type: 'KAM_STATUS', orderId: second.id } });
    expect(status.map((s) => s.meta)).toEqual([expect.objectContaining({ orderId: second.id, from: 'WIP', to: 'DELIVERED' })]);

    // Repeated run: nothing more.
    expect(
      await run([
        { order: num(7), client: c, date: '15/11/2026' },
        { order: num(8), client: c, date: '21/12/2026', status: 'Delivered' },
      ]),
    ).toMatchObject({ statusChanged: 0, datesChanged: 0, added: 0 });
    expect(await prisma.workEvent.count({ where: { projectId: p.id, type: 'KAM_STATUS' } })).toBe(1);
  });

  it('Revision from KAM on an order in QC closes its QC waiting ticket and rejects the held Delivery', async () => {
    const c = client(10);
    const p = await imported({ order: num(10), client: c });
    const o = await orderOf(p.id, num(10));
    await prisma.order.update({ where: { id: o.id }, data: { opsStage: 'QC' } });
    const held = await prisma.workItem.create({
      data: { projectId: p.id, orderId: o.id, kind: 'WORK_UPDATE', updateType: 'DELIVERY', fromSide: 'OPERATION', body: 'Final files attached', qcState: 'PENDING', createdById: admin },
      select: { id: true },
    });
    const opened = await prisma.$transaction((tx) => openOrderTicket(tx, { projectId: p.id, orderId: o.id, type: 'QC_WAITING', actorId: admin, at: new Date() }));
    await opened.publish();
    await run([{ order: num(10), client: c, status: 'Revision' }]);
    expect((await orderOf(p.id, num(10))).opsStage).toBe('REVISION');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: opened.ticketId }, select: { status: true } })).status).not.toBe('OPEN');
    expect((await prisma.workItem.findUniqueOrThrow({ where: { id: held.id }, select: { qcState: true } })).qcState).toBe('FAILED');
    await prisma.auditLog.deleteMany({ where: { entityId: opened.ticketId } });
    await prisma.ticket.deleteMany({ where: { id: opened.ticketId } });
    await prisma.workItem.deleteMany({ where: { id: held.id } });
  });

  it('"Sync from KAM" updates the dates with the same line', async () => {
    const c = client(9);
    const p = await imported({ order: num(9), client: c });
    tab = [HEADER, row({ order: num(9), client: c, deadline: '28/12/2026 18:00' })];
    const res = await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(sales));
    expect(res.status).toBe(200);
    expect(res.body.data.orders.changed).toBe(1);
    expect((await dateLines(p.id)).map((l) => (l.meta as { to: string }).to)).toEqual(['2026-12-28T12:00:00.000Z']);
  });
});
