import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-268 / ADR 0060 §3.1-3.2: the 5-minute job keeps a copy of the current tab in kam_rows.
// Search reading the mirror is covered in kam-import.test.ts, "Sync from KAM" in kam-fill.test.ts.

const { state } = vi.hoisted(() => ({ state: { source: null as null | Record<string, unknown> } }));
// The status run looks up the current tab; the test points it at its own tab so the dev mirror is never touched.
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  const real = createTestPrisma();
  const bind = (t: object, k: string | symbol) => {
    const v = Reflect.get(t, k);
    return typeof v === 'function' ? v.bind(t) : v;
  };
  const sheetSource = new Proxy(real.sheetSource, {
    get: (t, k) => (k === 'findFirst' && state.source ? async () => state.source : bind(t, k)),
  });
  return { prisma: new Proxy(real, { get: (t, k) => (k === 'sheetSource' ? sheetSource : bind(t, k)) }) };
});
vi.mock('../../src/modules/Notification/notification.service', () => ({ notifyNow: async () => undefined }));

import { findHeaders } from '../../src/lib/google/headers';
import { prisma } from '../../src/lib/prisma';
import { mirrorRowsOf, refreshMirrorSafely } from '../../src/modules/Sync/kam.mirror';
import { runStatusSync } from '../../src/modules/Sync/kam.status';

const tag = randomUUID().slice(0, 8);
let userId = '';
let sourceId = '';
const HEADER = ['Order Number', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Delivered Amount', 'Deadline'];
const row = (n: number, over: { order?: string; status?: string; amount?: string } = {}) => [
  over.order ?? `KM-${tag}-${n}`,
  over.status ?? 'WIP',
  '20/11/2026',
  `km_${tag}`,
  `KM${tag}-${n}`,
  over.amount ?? '$100',
  '3 days',
];
const columns = (tab: string[][]) => {
  const h = findHeaders(tab[0]);
  if (!h.ok) throw new Error('headers');
  return h.columns;
};
const mirror = () => prisma.kamRow.findMany({ where: { sourceId }, orderBy: { sheetRow: 'asc' } });
const refresh = (tab: string[][], at: Date) => refreshMirrorSafely(sourceId, tab, columns(tab), at);

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `KM-${tag}`, fullName: 'KM', email: `km-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `km ${tag}`, createdById: userId },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  await prisma.syncRun.deleteMany({ where: { userId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('mirror rows', () => {
  it('stores every row with a key, by column name; blank Order Number gets client|profile|Incoming Date', () => {
    const tab = [HEADER, row(1), ['', '', '', '', '', '', ''], row(2, { order: '' }), ['', 'WIP', '', '', '', '', '']];
    const rows = mirrorRowsOf(tab, columns(tab));
    expect(rows.map((r) => [r.sheetRow, r.orderKey])).toEqual([
      [2, `KM-${tag.toUpperCase()}-1`],
      [4, `KM${tag}-2|km_${tag}|2026-11-20`],
    ]);
    expect(rows[0]).toMatchObject({ clientUserId: `KM${tag}-1`, profileName: `km_${tag}`, projectKey: `km${tag}-1|km_${tag}` });
    expect(rows[0].values).toMatchObject({ 'Order Number': `KM-${tag}-1`, 'Delivered Amount': '$100', Deadline: '3 days' });
  });
});

describe('refresh', () => {
  it('inserts, leaves an unchanged row alone, updates a changed row and deletes a vanished one', async () => {
    const t1 = new Date('2026-12-07T10:00:00Z');
    expect(await refresh([HEADER, row(1), row(2), row(3)], t1)).toEqual({ inserted: 3, updated: 0, unchanged: 0, deleted: 0 });
    const first = await mirror();
    expect(first).toHaveLength(3);

    const t2 = new Date('2026-12-07T10:05:00Z');
    expect(await refresh([HEADER, row(1), row(2, { status: 'Delivered' })], t2)).toEqual({ inserted: 0, updated: 1, unchanged: 1, deleted: 1 });
    const second = await mirror();
    expect(second.map((r) => r.sheetRow)).toEqual([2, 3]);
    // Unchanged: same id and fingerprint, only lastSeenAt moved.
    expect(second[0]).toMatchObject({ id: first[0].id, fingerprint: first[0].fingerprint, lastSeenAt: t2 });
    expect(second[1].id).toBe(first[1].id);
    expect(second[1].fingerprint).not.toBe(first[1].fingerprint);
    expect((second[1].values as Record<string, string>)['Order status']).toBe('Delivered');
  });

  it('an empty read deletes nothing', async () => {
    const before = await mirror();
    expect(await refresh([HEADER], new Date('2026-12-07T10:10:00Z'))).toMatchObject({ skipped: 'empty', deleted: 0 });
    expect(await mirror()).toEqual(before);
  });
});

describe('the status run (job and "Sync status now")', () => {
  const source = () => ({ id: sourceId, spreadsheetId: 'x', tabName: `km ${tag}`, lastError: 'boom' });

  it('refreshes the mirror from the same sheet read and still creates nothing', async () => {
    state.source = source();
    const projects = await prisma.project.count();
    const tab = [HEADER, row(1), row(4)];
    const out = await runStatusSync({ readTab: async () => tab, now: () => new Date('2026-12-07T11:00:00Z') }, { trigger: 'MANUAL', userId });
    state.source = null;
    expect(out).toMatchObject({ status: 'done', changed: 0 });
    expect((await mirror()).map((r) => r.clientUserId)).toEqual([`KM${tag}-1`, `KM${tag}-4`]);
    expect(await prisma.project.count()).toBe(projects);
  });

  it('a sheet that is down keeps the mirror', async () => {
    const before = await mirror();
    state.source = source();
    const out = await runStatusSync(
      {
        readTab: async () => {
          throw new Error('boom');
        },
      },
      { trigger: 'MANUAL', userId },
    );
    state.source = null;
    expect(out.status).toBe('failed');
    expect(await mirror()).toEqual(before);
  });
});
