import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-272 / ADR 0060 §2.6: a project's orders and the order filter of the thread.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
// The KAM mirror is not part of this file: one order waits on Amount.
vi.mock('../../src/modules/Work/work.orderSync', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Work/work.orderSync')>()),
  waitingOrders: async () => [{ orderNumber: 'FO9', missing: ['Amount'] }],
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OV-${tag}-${name}`, fullName: name, email: `ov-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));

let rakib: U, nadia: U, outsider: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let projectId = '';
let oldOrder = '';
let newOrder = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const holdShifts: string[] = [];
beforeAll(async () => {
  [rakib, nadia, outsider] = await Promise.all([mk('Rakib'), mk('Nadia'), mk('Outsider')]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({ data: [{ userId: rakib.id, unitId: crafters }, { userId: nadia.id, unitId: teamA }, { userId: outsider.id, unitId: otherOps }] });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `ov_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile)); // T-279: Sales members list only held profiles
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ov ${tag}`, createdById: rakib.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  projectId = (
    await prisma.project.create({
      data: {
        sourceId,
        rowHash: 'h',
        profileName: `ov_${tag}_a`,
        profileId: profile,
        deliveredBy: 'x',
        teamId: crafters,
        serviceLineId: opsLine,
        status: 'WIP',
        orderDate: new Date('2026-11-01'),
        lastSyncedAt: new Date(),
        orderNumber: `OV-${tag}-1`,
        clientUserId: `Client ${tag}`,
        name: `Client ${tag}`,
        totalValueCents: 40000n,
        workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  const order = (n: string, kamStatus: 'DELIVERED' | 'WIP', startDate: string, valueCents: bigint) =>
    prisma.order.create({
      data: { projectId, orderKey: `OV-${tag}-${n}`, orderNumber: `OV-${tag}-${n}`, kamStatus, startDate: new Date(startDate), deadlineAt: new Date('2026-12-10T12:00:00Z'), valueCents, instructionUrl: `https://example.test/${n}`, deliveredBy: 'Crafters' },
      select: { id: true },
    });
  // Created newest first, so the answer's order comes from the start date.
  newOrder = (await order('2', 'WIP', '2026-12-03', 25000n)).id;
  oldOrder = (await order('1', 'DELIVERED', '2026-11-01', 15000n)).id;
  await prisma.project.update({ where: { id: projectId }, data: { currentOrderId: newOrder } });
  const item = (orderId: string, minute: number, body: string, cancelled = false) =>
    prisma.workItem.create({
      data: { projectId, orderId, kind: 'CLIENT_MESSAGE', fromSide: 'SALES', body, status: 'NEW', createdById: nadia.id, createdAt: new Date(Date.UTC(2026, 10, 2, 0, minute)), cancelledAt: cancelled ? new Date() : null },
      select: { id: true },
    });
  await item(oldOrder, 1, 'old one');
  await item(oldOrder, 2, 'old two');
  await item(oldOrder, 3, 'old cancelled', true);
  await item(newOrder, 4, 'new one');
  await prisma.workEvent.create({ data: { projectId, orderId: oldOrder, type: 'KAM_STATUS', meta: { from: 'WIP', to: 'DELIVERED' }, createdAt: new Date('2026-11-20T08:00:00Z') } });
  await prisma.workEvent.create({ data: { projectId, orderId: newOrder, type: 'INSTRUCTION_SHEET', meta: { url: 'https://example.test/2' } } });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `OV-${tag}` } }, [rakib.id]);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `OV-${tag}` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ov_${tag}` } } });
  await prisma.membership.deleteMany({ where: { userId: { in: [rakib.id, nadia.id, outsider.id] } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.delete({ where: { id } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: { in: [rakib.id, nadia.id, outsider.id] } } });
  invalidateOrgTree();
});

type OrderRow = { id: string; kamOrderId: string; status: string; valueCents: number; isCurrent: boolean; messageCount: number; deliveredAt: string | null; deliveredBy: string; instructionUrl: string; startDate: string; deadlineAt: string };

describe('GET /work/projects/:id/orders', () => {
  it('lists the orders oldest first, with the current flag, counts and the project total', async () => {
    for (const who of [rakib, nadia]) {
      const res = await get(who, `/projects/${projectId}/orders`);
      expect(res.status).toBe(200);
      const orders = res.body.data.orders as OrderRow[];
      expect(orders.map((o) => o.id)).toEqual([oldOrder, newOrder]);
      expect(orders[0]).toMatchObject({ kamOrderId: `OV-${tag}-1`, status: 'DELIVERED', valueCents: 15000, isCurrent: false, messageCount: 2, deliveredBy: 'Crafters', instructionUrl: 'https://example.test/1' });
      expect(orders[0].deliveredAt).toBe('2026-11-20T08:00:00.000Z');
      expect(orders[0].startDate).toContain('2026-11-01');
      expect(orders[1]).toMatchObject({ status: 'WIP', valueCents: 25000, isCurrent: true, messageCount: 1, deliveredAt: null });
      expect(res.body.data.totalValueCents).toBe(40000);
    }
  });

  it('gives the waiting orders to the Sales side only', async () => {
    const sales = await get(nadia, `/projects/${projectId}/orders`);
    expect(sales.body.data.waiting).toEqual([{ orderNumber: 'FO9', missing: ['Amount'] }]);
    const ops = await get(rakib, `/projects/${projectId}/orders`);
    expect(ops.body.data.waiting).toEqual([]);
  });

  it("the project list row carries the current order's value", async () => {
    const res = await get(nadia, '/projects?tab=WIP');
    expect(res.status).toBe(200);
    const row = (res.body.data as { id: string; orderValueCents?: number | null; amountCents: number }[]).find((r) => r.id === projectId);
    expect(row).toMatchObject({ orderValueCents: 25000, amountCents: 40000 });
  });

  it("another team's project is not found", async () => {
    const res = await get(outsider, `/projects/${projectId}/orders`);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found');
    expect(JSON.stringify(res.body)).not.toContain(`OV-${tag}-1`);
  });

  it('a bad id or no login is refused', async () => {
    expect((await get(rakib, '/projects/not-an-id/orders')).status).toBe(404);
    expect((await get(rakib, `/projects/${randomUUID()}/orders`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/work/projects/${projectId}/orders`)).status).toBe(401);
  });
});

describe('the thread and its order filter', () => {
  it('items and events carry orderId', async () => {
    const res = await get(rakib, `/projects/${projectId}?peek=1`);
    expect(res.status).toBe(200);
    const items = res.body.data.items as { body: string; orderId: string }[];
    expect(items.map((i) => [i.body, i.orderId])).toEqual([['old one', oldOrder], ['old two', oldOrder], ['new one', newOrder]]);
    const events = res.body.data.events as { type: string; orderId: string }[];
    expect(events.find((e) => e.type === 'INSTRUCTION_SHEET')?.orderId).toBe(newOrder);
  });

  it('the filter returns only that order', async () => {
    const res = await get(rakib, `/projects/${projectId}/history?orderId=${oldOrder}`);
    expect(res.status).toBe(200);
    expect((res.body.data.items as { body: string }[]).map((i) => i.body)).toEqual(['old one', 'old two']);
    expect((res.body.data.events as { type: string }[]).map((e) => e.type)).toEqual(['KAM_STATUS']);
    const other = await get(rakib, `/projects/${projectId}/history?orderId=${newOrder}`);
    expect((other.body.data.items as { body: string }[]).map((i) => i.body)).toEqual(['new one']);
    expect((other.body.data.events as { type: string }[]).map((e) => e.type)).toEqual(['INSTRUCTION_SHEET']);
  });

  it("the filter is refused on another team's project", async () => {
    const res = await get(outsider, `/projects/${projectId}/history?orderId=${oldOrder}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('old one');
  });
});
