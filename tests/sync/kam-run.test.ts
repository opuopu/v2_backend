import { beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0120: one KAM sync for the 10-minute run, Update order statuses and the webhook, and its one row in the sync log.

const { runs, statusRun, importRun } = vi.hoisted(() => ({
  runs: [] as Record<string, any>[],
  statusRun: vi.fn(),
  importRun: vi.fn(),
}));

vi.mock('../../src/lib/prisma', () => ({
  prisma: {
    syncRun: {
      create: async ({ data }: { data: Record<string, unknown> }) => runs.push(data),
      findFirst: async () => {
        const last = [...runs].reverse().find((r) => r.details?.source === 'sync');
        return last ? { details: last.details } : null;
      },
    },
    orgUnit: { findMany: async () => [{ id: 'team-a', name: 'FSD Team 4' }] },
  },
}));
vi.mock('../../src/lib/google/readTab', () => ({ readSheetTab: vi.fn(), sheetCells: undefined }));
vi.mock('../../src/modules/Sync/kam.status', () => ({ runStatusSyncInSlot: statusRun }));
vi.mock('../../src/modules/Work/work.kamImport', () => ({ autoImportNew: importRun }));

import { kamAutoSync } from '../../src/modules/Sync/kam.job';
import { runKamSync } from '../../src/modules/Sync/kam.run';
import { importSummary } from '../../src/modules/Sync/sync.importLog';

const startedAt = new Date('2026-12-24T04:00:00Z');
const tab = { source: { id: 's', spreadsheetId: 'x', tabName: 'Dec' }, rows: [], headers: { ok: true, columns: {} } };
const changed = { orderId: 'o-1', orderNumber: 'FU1', projectId: 'p-1', teamId: 'team-a', client: 'acme', profile: 'Prime', changes: [{ field: 'Order status', from: 'WIP', to: 'DELIVERED' }] };
const status = (quiet: boolean, updated: unknown[] = []) => ({
  status: 'done',
  changed: updated.length,
  rowsRead: 40,
  syncedAt: startedAt,
  pending: { startedAt, rowsRead: 40, changed: updated.length, message: `Status sync: ${updated.length} changed`, quiet, updated, tab },
});
const item = (kind: string, orderNumber: string) => ({
  kind,
  client: 'acme',
  profile: 'Prime',
  orderNumber,
  teamId: kind === 'skipped' ? null : 'team-a',
  team: null,
  projectId: kind === 'skipped' ? null : `p-${orderNumber}`,
  reason: kind === 'skipped' ? 'Delivered By is empty' : null,
});
const found = (created: number, joined: number, skippedNumbers: string[] = []) => {
  const items = [
    ...Array.from({ length: created }, (_, i) => item('created', `FC${i}`)),
    ...Array.from({ length: joined }, (_, i) => item('joined', `FJ${i}`)),
    ...skippedNumbers.map((n) => item('skipped', n)),
  ];
  return {
    status: 'done',
    created,
    joined,
    skipped: skippedNumbers.map((n) => ({ key: `acme|prime ${n}`, reason: 'Delivered By is empty' })),
    log: { source: 'sync', created, joined, skipped: skippedNumbers.length, items },
  };
};
const deps = { readTab: vi.fn() };

beforeEach(() => {
  runs.length = 0;
  statusRun.mockReset();
  importRun.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('the KAM sync and its log row (ADR 0120)', () => {
  it('writes one row with each new thread, joined order, updated order (field, old → new) and skipped order', async () => {
    statusRun.mockResolvedValue(status(false, [changed]));
    importRun.mockResolvedValue(found(2, 1, ['FS1']));
    await runKamSync(deps, { trigger: 'SCHEDULE' });
    expect(statusRun).toHaveBeenCalledWith(deps, { trigger: 'SCHEDULE', userId: null, defer: true });
    // New orders are looked for in the same read of the tab.
    expect(importRun).toHaveBeenCalledWith(expect.any(Date), tab);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'SCHEDULE', userId: null, ok: true, rowsRead: 40, created: 3, filled: 1, startedAt });
    const d = runs[0].details;
    expect(d).toMatchObject({ source: 'sync', created: 2, joined: 1, updated: 1, skipped: 1 });
    expect(d.items.map((i: { kind: string }) => i.kind)).toEqual(['created', 'created', 'joined', 'updated', 'skipped']);
    expect(d.items.find((i: { kind: string }) => i.kind === 'updated')).toMatchObject({ orderNumber: 'FU1', team: 'FSD Team 4', projectId: 'p-1', changes: [{ field: 'Order status', from: 'WIP', to: 'DELIVERED' }] });
    expect(d.items.find((i: { kind: string }) => i.kind === 'skipped')).toMatchObject({ orderNumber: 'FS1', reason: 'Delivered By is empty', team: null });
    expect(importSummary(d)).toBe('2 new threads, 1 order joined, 1 order updated, 1 skipped');
  });

  it('writes no row when nothing changed and nothing new was skipped', async () => {
    statusRun.mockResolvedValue(status(true));
    importRun.mockResolvedValue(found(0, 0));
    expect((await runKamSync(deps, { trigger: 'SCHEDULE' })).logged).toBe(false);
    expect(runs).toHaveLength(0);
  });

  it('the same skipped orders are written once, by any trigger, and again only when the list changes', async () => {
    statusRun.mockResolvedValue(status(true));
    importRun.mockResolvedValue(found(0, 0, ['FS1']));
    await runKamSync(deps, { trigger: 'SCHEDULE' });
    expect(runs).toHaveLength(1);
    // The Super Admin's button in another process reads the last row, so it does not write them again.
    await runKamSync(deps, { trigger: 'MANUAL', userId: 'admin-1' });
    expect(runs).toHaveLength(1);
    importRun.mockResolvedValue(found(0, 0, ['FS1', 'FS2']));
    await runKamSync(deps, { trigger: 'MANUAL', userId: 'admin-1' });
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ trigger: 'MANUAL', userId: 'admin-1', details: { skipped: 2 } });
  });

  it('an updated order alone is a row; a new thread alone is a row', async () => {
    statusRun.mockResolvedValue(status(true, [changed]));
    importRun.mockResolvedValue(found(0, 0));
    expect((await runKamSync(deps, { trigger: 'SCHEDULE' })).logged).toBe(true);
    statusRun.mockResolvedValue(status(true));
    importRun.mockResolvedValue(found(1, 0));
    expect((await runKamSync(deps, { trigger: 'SCHEDULE' })).logged).toBe(true);
    expect(runs.map((r) => [r.created, r.filled])).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it('the button and the webhook stop when the slot is taken; the 10-minute run still looks for new orders', async () => {
    statusRun.mockResolvedValue({ status: 'busy', syncedAt: startedAt, nextAt: startedAt });
    importRun.mockResolvedValue(found(0, 2));
    await runKamSync(deps, { trigger: 'MANUAL', userId: 'admin-1' });
    await runKamSync(deps, { trigger: 'SCHEDULE' });
    expect(importRun).not.toHaveBeenCalled();
    await kamAutoSync();
    expect(importRun).toHaveBeenCalledWith(expect.any(Date), undefined);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'SCHEDULE', rowsRead: 0, created: 2, message: 'Looked for new orders (the status sync had just run)' });
  });

  it('a failed look for new orders is noted once, not on every run', async () => {
    statusRun.mockResolvedValue(status(true));
    importRun.mockResolvedValue({ status: 'failed', message: 'boom' });
    await runKamSync(deps, { trigger: 'SCHEDULE' });
    importRun.mockRejectedValue(new Error('boom'));
    await runKamSync(deps, { trigger: 'SCHEDULE' });
    expect(runs).toHaveLength(1);
    expect(runs[0].message).toBe('Status sync: 0 changed; New orders not looked for: boom');
  });

  it('a failed sheet read does not look for new orders and writes nothing more here', async () => {
    statusRun.mockResolvedValue({ status: 'failed', message: 'socket hang up' });
    await runKamSync(deps, { trigger: 'SCHEDULE' });
    expect(importRun).not.toHaveBeenCalled();
    expect(runs).toHaveLength(0);
  });
});
