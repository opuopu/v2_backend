import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0078: a thread turns read-only 14 days after the project was delivered (the latest KAM change to Delivered,
// or the last activity when it was imported as Delivered). A project that is not Delivered never locks.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { prisma } from '../../src/lib/prisma';
import { ARCHIVE_DAYS, THREAD_LOCKED, isThreadLocked, lockAtOf, requireThreadOpen } from '../../src/modules/Work/work.archive';

const tag = randomUUID().slice(0, 8);
const DAY = 24 * 3_600_000;
const now = new Date('2026-12-11T12:00:00Z');
let adminId = '',
  sourceId = '';
const projects: string[] = [];

const mkProject = async (status: 'WIP' | 'DELIVERED' | 'REVISION', workActivityAt: Date | null = null) => {
  const p = await prisma.project.create({
    data: {
      orderNumber: `ARC-${tag}-${projects.length}`,
      sourceId,
      rowHash: 'h',
      profileName: 'p',
      clientUserId: 'c',
      deliveredBy: 'x',
      status,
      orderDate: new Date('2026-11-01'),
      lastSyncedAt: now,
      workActivityAt,
    },
    select: { id: true, status: true, workActivityAt: true },
  });
  projects.push(p.id);
  return p;
};
const delivered = (projectId: string, at: Date) =>
  prisma.workEvent.create({ data: { projectId, type: 'KAM_STATUS', meta: { from: 'WIP', to: 'DELIVERED' }, createdAt: at } });

beforeAll(async () => {
  adminId = (
    await prisma.user.create({
      data: { employeeId: `ARC-${tag}`, fullName: 'Arc', email: `arc-${tag}@example.test`, accountStatus: 'ACTIVE', systemRole: 'SUPER_ADMIN' },
      select: { id: true },
    })
  ).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: {
        month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)),
        spreadsheetId: 'x',
        tabName: `arc ${tag}`,
        createdById: adminId,
      },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: adminId } });
  await prisma.$disconnect();
});

describe('thread read-only after delivery', () => {
  it('locks 14 days after the latest change to Delivered, not before', async () => {
    const old = await mkProject('DELIVERED');
    await delivered(old.id, new Date(now.getTime() - 30 * DAY));
    await delivered(old.id, new Date(now.getTime() - (ARCHIVE_DAYS + 1) * DAY));
    expect(await isThreadLocked(old, now)).toBe(true);
    await expect(requireThreadOpen(old, now)).rejects.toMatchObject({ statusCode: 409, message: THREAD_LOCKED });

    const fresh = await mkProject('DELIVERED');
    await delivered(fresh.id, new Date(now.getTime() - 3 * DAY));
    expect(await isThreadLocked(fresh, now)).toBe(false);
    expect((await lockAtOf(fresh))!.getTime()).toBe(now.getTime() - 3 * DAY + ARCHIVE_DAYS * DAY);
    await expect(requireThreadOpen(fresh, now)).resolves.toBeUndefined();
  });

  it('uses the last activity for a project imported as Delivered', async () => {
    const imported = await mkProject('DELIVERED', new Date(now.getTime() - 20 * DAY));
    expect(await isThreadLocked(imported, now)).toBe(true);
    const silent = await mkProject('DELIVERED', null);
    expect(await isThreadLocked(silent, now)).toBe(false);
  });

  it('never locks a project that is not Delivered (a Revision opens it again)', async () => {
    const back = await mkProject('REVISION', new Date(now.getTime() - 60 * DAY));
    await delivered(back.id, new Date(now.getTime() - 40 * DAY));
    expect(await isThreadLocked(back, now)).toBe(false);
    expect(await isThreadLocked(await mkProject('WIP'), now)).toBe(false);
  });
});
