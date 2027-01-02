import { describe, expect, it, vi } from 'vitest';

// A project follows its open current order (ADR 0154 amendment), in the sync's join and in the backfill script: the
// current order is worked out again from the orders, and a project only moves to the current KAM tab, when the order's
// number is in it. Cases from production: evilkam (joined new orders, project still Delivered on the old order) and
// darcyhall326 (carried-forward order still stored with December's tab id, project already on January).

vi.mock('../../src/lib/prisma', () => ({ prisma: {} }));

import { recomputeCurrentOrder } from '../../src/modules/Work/work.orderSync';
import { normaliseOrderKey } from '../../src/modules/Sync/kam.mirror';
import { planBackfill } from '../../scripts/kam-project-backfill';

const DEC = 'dec-tab';
const JAN = 'jan-tab';
const day = (d: string) => new Date(`${d}T00:00:00Z`);
type O = { id: string; orderKey: string; orderNumber: string; kamStatus: string; startDate: Date | null; createdAt: Date; sourceId: string | null; sheetRow: number | null };
const o = (id: string, kamStatus: string, start: string, sourceId: string | null, sheetRow: number | null): O => ({ id, orderKey: id, orderNumber: id, kamStatus, startDate: day(start), createdAt: day(start), sourceId, sheetRow });

const world = (p: { status: string; sourceId: string | null; currentOrderId: string | null }, orders: O[], mirror: { orderKey: string; sheetRow: number }[]) => {
  const project = { id: 'p1', clientUserId: 'evilkam', profileName: 'seo_boostify_Fiverr', origin: 'KAM', notInSheetAt: null, sheetRow: 7, source: { tabName: p.sourceId === DEC ? 'December' : 'January' }, team: { name: 'Team SEO' }, ...p };
  const updates: Record<string, unknown>[] = [];
  const events: unknown[] = [];
  const current = { id: JAN, tabName: 'January' };
  const db = {
    sheetSource: { findFirst: async () => current },
    kamRow: {
      findFirst: async ({ where }: { where: { orderKey: string } }) => mirror.find((r) => r.orderKey === where.orderKey) ?? null,
      findMany: async () => mirror,
    },
    order: { findMany: async () => orders },
    project: {
      findUnique: async () => project,
      findMany: async () => [{ ...project, currentOrder: orders.find((x) => x.id === project.currentOrderId) ?? null, orders }],
      update: async ({ data }: { data: Record<string, unknown> }) => updates.push(data),
    },
    workEvent: { create: async (e: unknown) => events.push(e) },
  };
  return { db, updates, events };
};

describe('evilkam: new open orders joined a Delivered project on an old tab', () => {
  const orders = [o('FO41C3F2C8184_SEO', 'DELIVERED', '2026-12-05', DEC, 30), o('FO11C4C825B87SEO', 'WIP', '2027-01-02', JAN, 457)];
  const stale = { status: 'DELIVERED', sourceId: DEC, currentOrderId: 'FO41C3F2C8184_SEO' };
  const mirror = [{ orderKey: 'FO11C4C825B87SEO', sheetRow: 457 }];

  it('the join makes the newest open order current; the project takes its status and moves to the current tab', async () => {
    const { db, updates, events } = world(stale, orders, mirror);
    expect(await recomputeCurrentOrder(db as never, 'p1', day('2027-01-02'))).toBe('FO11C4C825B87SEO');
    expect(updates).toEqual([expect.objectContaining({ currentOrderId: 'FO11C4C825B87SEO', status: 'WIP', sourceId: JAN, sheetRow: 457, notInSheetAt: null })]);
    expect(events).toHaveLength(1);
  });

  it('the backfill lists it: the stored current order is not trusted', async () => {
    const { db } = world(stale, orders, mirror);
    const [fix, ...rest] = await planBackfill(db as never, normaliseOrderKey);
    expect(rest).toEqual([]);
    expect(fix.set).toEqual({ currentOrderId: 'FO11C4C825B87SEO', status: 'WIP', sourceId: JAN, sheetRow: 457 });
  });
});

describe('darcyhall326: a carried-forward order still stored with December, project on January', () => {
  const orders = [o('FO5151C0D1A13', 'WIP', '2026-12-20', DEC, 88)];
  const onJan = { status: 'WIP', sourceId: JAN, currentOrderId: 'FO5151C0D1A13' };

  it('the join never moves it back to December', async () => {
    const { db, updates } = world(onJan, orders, [{ orderKey: 'FO5151C0D1A13', sheetRow: 212 }]);
    await recomputeCurrentOrder(db as never, 'p1');
    expect(updates).toEqual([]);
  });

  it('the backfill leaves it alone, in the current tab or not', async () => {
    for (const mirror of [[{ orderKey: 'FO5151C0D1A13', sheetRow: 212 }], []]) {
      const { db } = world(onJan, orders, mirror);
      expect(await planBackfill(db as never, normaliseOrderKey)).toEqual([]);
    }
  });

  it('a project still on December moves to January only when the order is in the January tab', async () => {
    const onDec = { ...onJan, sourceId: DEC };
    let w = world(onDec, orders, [{ orderKey: 'FO5151C0D1A13', sheetRow: 212 }]);
    expect((await planBackfill(w.db as never, normaliseOrderKey))[0].set).toEqual({ sourceId: JAN, sheetRow: 212 });
    await recomputeCurrentOrder(w.db as never, 'p1');
    expect(w.updates).toEqual([expect.objectContaining({ sourceId: JAN, sheetRow: 212 })]);
    w = world(onDec, orders, []);
    expect(await planBackfill(w.db as never, normaliseOrderKey)).toEqual([]);
    await recomputeCurrentOrder(w.db as never, 'p1');
    expect(w.updates).toEqual([]);
  });
});
