import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedSlaSettings } from '../../prisma/seedData';
import { createTestPrisma, rejection } from '../helpers/db';

// T-288 / ADR 0060 §6: tickets, ticket_steps and project_helpers constraints; sla.* seed keeps edits.

const prisma = createTestPrisma();
const tag = randomUUID().slice(0, 8);
let userId = '';
let otherUserId = '';
const projectIds: string[] = [];

const projectWithOrder = async (n: number) => {
  const p = await prisma.project.create({
    data: { projectKey: `tk${tag}-${n}|p`, clientUserId: `TK${tag}-${n}`, profileName: 'p', rowHash: 'h', status: 'WIP', lastSyncedAt: new Date() },
    select: { id: true },
  });
  projectIds.push(p.id);
  const o = await prisma.order.create({ data: { projectId: p.id, orderKey: `TK-${tag}-${n}`, kamStatus: 'WIP' }, select: { id: true } });
  return { projectId: p.id, orderId: o.id };
};

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `TK-${tag}`, fullName: 'TK', email: `tk-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  otherUserId = (await prisma.user.create({ data: { employeeId: `TK2-${tag}`, fullName: 'TK2', email: `tk2-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
  await prisma.$disconnect();
});

describe('tickets', () => {
  it('refuses a second open system ticket of the same type on one order, and allows it once the first is closed', async () => {
    const { projectId, orderId } = await projectWithOrder(1);
    const data = { projectId, orderId, type: 'QC_WAITING' as const, ownerSide: 'OPERATION' as const };
    const first = await prisma.ticket.create({ data });
    expect(first).toMatchObject({ status: 'OPEN', openedById: null, itemId: null });
    expect(await rejection(prisma.ticket.create({ data }))).toMatch(/Unique|unique|P2002/);

    // Another system type on the same order is fine.
    await prisma.ticket.create({ data: { ...data, type: 'NO_DAILY_LOG' } });

    await prisma.ticket.update({ where: { id: first.id }, data: { status: 'CLOSED', closedAt: new Date() } });
    const again = await prisma.ticket.create({ data });
    expect(again.status).toBe('OPEN');
  });

  it('allows two open person tickets of the same type on one order', async () => {
    const { projectId, orderId } = await projectWithOrder(2);
    const data = { projectId, orderId, type: 'CLIENT_ISSUE' as const, ownerSide: 'OPERATION' as const, openedById: userId };
    await prisma.ticket.create({ data });
    await prisma.ticket.create({ data });
    expect(await prisma.ticket.count({ where: { orderId, status: 'OPEN' } })).toBe(2);
  });

  it('goes with its project', async () => {
    const { projectId } = await projectWithOrder(3);
    const t = await prisma.ticket.create({ data: { projectId, type: 'REQUEST_INFO', ownerSide: 'SALES' } });
    await prisma.ticketStep.create({ data: { ticketId: t.id, step: 'REMINDER' } });
    await prisma.project.delete({ where: { id: projectId } });
    expect(await prisma.ticket.count({ where: { id: t.id } })).toBe(0);
    expect(await prisma.ticketStep.count({ where: { ticketId: t.id } })).toBe(0);
  });
});

describe('ticket_steps', () => {
  it('refuses a second row for the same ticket and step', async () => {
    const { projectId, orderId } = await projectWithOrder(4);
    const t = await prisma.ticket.create({ data: { projectId, orderId, type: 'CLIENT_ISSUE', ownerSide: 'OPERATION' } });
    await prisma.ticketStep.create({ data: { ticketId: t.id, step: 'REMINDER', meta: { hours: 4, notifiedUserIds: [] } } });
    expect(await rejection(prisma.ticketStep.create({ data: { ticketId: t.id, step: 'REMINDER' } }))).toMatch(/Unique|unique|P2002/);
    await prisma.ticketStep.create({ data: { ticketId: t.id, step: 'ESCALATION_1' } });
  });
});

describe('project_helpers', () => {
  it('is unique on project + user', async () => {
    const { projectId } = await projectWithOrder(5);
    await prisma.projectHelper.create({ data: { projectId, userId: otherUserId, addedById: userId } });
    expect(await rejection(prisma.projectHelper.create({ data: { projectId, userId: otherUserId, addedById: userId } }))).toMatch(/Unique|unique|P2002/);
    await prisma.projectHelper.create({ data: { projectId, userId, addedById: userId } });
  });
});

describe('sla.* seed', () => {
  it('fills a missing key and leaves an edited value alone', async () => {
    const key = 'sla.clientIssue.reminderHours';
    const before = await prisma.appSetting.findUnique({ where: { key } });
    try {
      await prisma.appSetting.upsert({ where: { key }, update: { value: 7 }, create: { key, value: 7 } });
      await seedSlaSettings(prisma);
      expect((await prisma.appSetting.findUniqueOrThrow({ where: { key } })).value).toBe(7);
      expect(await prisma.appSetting.count({ where: { key: { startsWith: 'sla.' } } })).toBeGreaterThanOrEqual(16);
      expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'sla.clientWantsUpdate.escalation2Hours' } })).value).toBeDefined();
    } finally {
      if (before) await prisma.appSetting.update({ where: { key }, data: { value: before.value as number } });
      else await prisma.appSetting.delete({ where: { key } });
    }
  });
});
