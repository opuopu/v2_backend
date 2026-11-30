import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestPrisma, rejection } from '../helpers/db';
import { readStatus } from '../../src/modules/Sync/kam.values';

// T-158 / ADR 0033: the My Work v2 tables.
const prisma = createTestPrisma();
const tag = randomUUID().slice(0, 8);
let userId = '';
let projectId = '';

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `WS-${tag}`, fullName: 'Work schema', email: `ws-${tag}@example.test` }, select: { id: true } })).id;
  const any = await prisma.project.findFirst({ select: { id: true } });
  projectId = any?.id ?? '';
});

afterAll(async () => {
  await prisma.workItem.deleteMany({ where: { createdById: userId } });
  await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('My Work v2 schema', () => {
  it('reads Maintenance from the KAM sheet', () => {
    expect(readStatus(' maintenance ')).toBe('MAINTENANCE');
  });

  it('stores an item with a status and a quick update without one', async () => {
    if (!projectId) return;
    const item = await prisma.workItem.create({ data: { projectId, kind: 'CLIENT_MESSAGE', fromSide: 'SALES', body: 'x', status: 'NEW', createdById: userId } });
    expect(item.status).toBe('NEW');
    const quick = await prisma.workItem.create({ data: { projectId, kind: 'QUICK_UPDATE', fromSide: 'SALES', body: 'Any update for the client?', createdById: userId } });
    expect(quick.status).toBeNull();
  });

  it('rejects a quick update with a status and an item without one', async () => {
    if (!projectId) return;
    expect(await rejection(prisma.workItem.create({ data: { projectId, kind: 'QUICK_UPDATE', fromSide: 'SALES', status: 'NEW', createdById: userId } }))).toMatch(/status_by_kind/);
    expect(await rejection(prisma.workItem.create({ data: { projectId, kind: 'WORK_UPDATE', fromSide: 'OPERATION', createdById: userId } }))).toMatch(/status_by_kind/);
  });
});
