import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestPrisma, rejection } from '../helpers/db';

// T-267 / ADR 0060 §2: orders and kam_rows exist; orderId is optional on items, events and meetings.

const prisma = createTestPrisma();
const tag = randomUUID().slice(0, 8);
let userId = '';
let sourceId = '';
const projectIds: string[] = [];

const project = async (n: number) => {
  const p = await prisma.project.create({
    data: { projectKey: `os${tag}-${n}|p`, clientUserId: `OS${tag}-${n}`, profileName: 'p', rowHash: 'h', status: 'WIP', lastSyncedAt: new Date() },
    select: { id: true },
  });
  projectIds.push(p.id);
  return p.id;
};

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `OS-${tag}`, fullName: 'OS', email: `os-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `os ${tag}`, createdById: userId },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('orders', () => {
  it('is unique on project + order key; the same key under another project is allowed', async () => {
    const a = await project(1);
    const b = await project(2);
    await prisma.order.create({ data: { projectId: a, orderKey: `K-${tag}`, kamStatus: 'WIP' } });
    expect(await rejection(prisma.order.create({ data: { projectId: a, orderKey: `K-${tag}`, kamStatus: 'WIP' } }))).toMatch(/Unique|unique|P2002/);
    const other = await prisma.order.create({ data: { projectId: b, orderKey: `K-${tag}`, kamStatus: 'WIP' } });
    expect(other).toMatchObject({ opsStage: 'TODO', priority: 'MEDIUM', assigneeId: null });
  });

  it('lets orderId be null on an item, an event and a meeting, and sets them null when the order goes', async () => {
    const p = await project(3);
    const item = await prisma.workItem.create({ data: { projectId: p, kind: 'QUICK_UPDATE', fromSide: 'SALES', createdById: userId } });
    const event = await prisma.workEvent.create({ data: { projectId: p, type: 'POSTED' } });
    const meeting = await prisma.updateMeeting.create({ data: { projectId: p, scheduledAt: new Date(), createdById: userId } });
    expect([item.orderId, event.orderId, meeting.orderId]).toEqual([null, null, null]);

    const order = await prisma.order.create({ data: { projectId: p, orderKey: `D-${tag}`, kamStatus: 'WIP' } });
    await prisma.project.update({ where: { id: p }, data: { currentOrderId: order.id } });
    await prisma.workItem.update({ where: { id: item.id }, data: { orderId: order.id } });
    await prisma.workEvent.update({ where: { id: event.id }, data: { orderId: order.id } });
    await prisma.updateMeeting.update({ where: { id: meeting.id }, data: { orderId: order.id } });
    // The data model (v4-data-model.md) sets these links to SetNull: deleting an order never deletes history.
    await prisma.order.delete({ where: { id: order.id } });
    expect((await prisma.workItem.findUniqueOrThrow({ where: { id: item.id } })).orderId).toBeNull();
    expect((await prisma.workEvent.findUniqueOrThrow({ where: { id: event.id } })).orderId).toBeNull();
    expect((await prisma.updateMeeting.findUniqueOrThrow({ where: { id: meeting.id } })).orderId).toBeNull();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p } })).currentOrderId).toBeNull();
  });

  it('goes with its project', async () => {
    const p = await project(4);
    await prisma.order.create({ data: { projectId: p, orderKey: `C-${tag}`, kamStatus: 'WIP' } });
    await prisma.project.delete({ where: { id: p } });
    expect(await prisma.order.count({ where: { projectId: p } })).toBe(0);
  });
});

describe('kam_rows', () => {
  it('is unique on source + sheet row, and goes with its source', async () => {
    const row = { sourceId, sheetRow: 2, orderKey: 'O', clientUserId: 'c', profileName: 'p', projectKey: 'c|p', values: {}, fingerprint: 'f', lastSeenAt: new Date() };
    await prisma.kamRow.create({ data: row });
    expect(await rejection(prisma.kamRow.create({ data: row }))).toMatch(/Unique|unique|P2002/);
    await prisma.kamRow.create({ data: { ...row, sheetRow: 3, orderKey: 'O' } });
    expect(await prisma.kamRow.count({ where: { sourceId } })).toBe(2);
  });
});
