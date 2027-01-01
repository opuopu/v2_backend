import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0058 §4, T-259: the status-only KAM sync, "Sync status now" and the shared 5-minute slot.

const { db, fake, readTab, counters } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    source: null as Row | null,
    projects: [] as Row[],
    events: [] as Row[],
    runs: [] as Row[],
    updates: [] as Row[],
  };
  const counters = { creates: 0 };
  const readTab = vi.fn(async (_id: string, _tab: string): Promise<string[][]> => []);
  const tree = [
    { id: 'sales-dept', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
    { id: 'sales-team', type: 'TEAM', departmentKind: null, parentId: 'sales-dept', isActive: true },
    { id: 'ops-dept', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
    { id: 'ops-line', type: 'SERVICE_LINE', departmentKind: null, parentId: 'ops-dept', isActive: true },
    { id: 'ops-team', type: 'TEAM', departmentKind: null, parentId: 'ops-line', isActive: true },
  ];
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    $executeRaw: async () => 0,
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { ...u, memberships: db.members[u.id] ?? [], toolPermissions: [], complaintManager: null } : null;
      },
      findMany: async () => [],
    },
    orgUnit: { findMany: async () => tree },
    sheetSource: {
      findFirst: async () => db.source,
      update: async ({ data }: Row) => Object.assign(db.source!, data),
    },
    project: {
      findMany: async ({ where }: Row) =>
        db.projects
          .filter((p) => where.projectKey.in.includes(p.projectKey))
          .map((p) => ({ orders: [], ...p }))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      update: async ({ where, data }: Row) => {
        db.updates.push({ id: where.id, data });
        return Object.assign(db.projects.find((p) => p.id === where.id)!, data);
      },
      create: async () => {
        counters.creates++;
        return {};
      },
      upsert: async () => {
        counters.creates++;
        return {};
      },
    },
    workEvent: { create: async ({ data }: Row) => db.events.push(data) },
    syncRun: { create: async ({ data }: Row) => db.runs.push(data) },
    // ADR 0151: the Delivered By switch, never set here (on).
    appSetting: { findUnique: async () => null },
  };
  return { db, fake, readTab, counters };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/google/readTab', () => ({ readSheetTab: readTab, sheetCells: undefined }));
vi.mock('../../src/modules/Notification/notification.service', async (orig) => ({
  ...(await orig<object>()),
  notifyNow: vi.fn(async () => undefined),
}));

const newOrders = vi.hoisted(() => vi.fn(async () => ({ status: 'done', created: 0, joined: 0, skipped: [], log: { source: 'sync', created: 0, joined: 0, skipped: 0, items: [] } })));
vi.mock('../../src/modules/Work/work.kamImport', async (orig) => ({ ...(await orig<object>()), autoImportNew: newOrders }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { PgRateLimitStore } from '../../src/lib/pgRateLimitStore';
import type { RateLimitHit } from '../../src/lib/rateLimiter';
import { kamAutoSync } from '../../src/modules/Sync/kam.job';
import {
  freeStatusSlot,
  statusSlotFreeAt,
  STATUS_SYNC_WINDOW_MS,
  takeStatusSlot,
  useStatusSlotStore,
  type StatusSlotStore,
} from '../../src/modules/Sync/kam.status';
import { resetWebhookLimit } from '../../src/modules/Sync/sync.service';
import { createTestPrisma } from '../helpers/db';

/** A shared counter with a clock the test moves, standing in for rate_limit_counters. */
let clock = Date.parse('2026-12-01T04:40:00.000Z'); // 10:40 in Dhaka
const counter = new Map<string, RateLimitHit>();
const memorySlot: StatusSlotStore = {
  increment: async (key, windowMs) => {
    const cur = counter.get(key);
    const hit = cur && cur.resetAt > clock ? { count: cur.count + 1, resetAt: cur.resetAt } : { count: 1, resetAt: clock + windowMs };
    counter.set(key, hit);
    return hit;
  },
  decrement: async (key) => {
    const cur = counter.get(key);
    if (cur) counter.set(key, { ...cur, count: Math.max(0, cur.count - 1) });
  },
  reset: async (key) => void counter.delete(key),
  peek: async (key) => {
    const cur = counter.get(key);
    return cur && cur.resetAt > clock ? cur : null;
  },
};
useStatusSlotStore(memorySlot);

const p = (n: number) => `25900000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SALES_MEMBER = p(1);
const SALES_LEAD = p(2);
const OPS_LEAD = p(3);
const OPS_MANAGER = p(4);
const OPS_MEMBER = p(5);
const ADMIN = p(6);
const ADMIN2 = p(60);
const VIEWER = p(7);
const OPS_HEAD = p(8);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER') => ({ id, systemRole, accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null });
const now = (as: string) => request(app).post('/api/v1/sync/status-now').set('Authorization', auth(as));
const status = (as: string) => request(app).get('/api/v1/sync/status').set('Authorization', auth(as));

const HEADER = ['Client User ID', 'Profile Name', 'Order status', 'Incoming Date', 'Total Project Value', 'Delivered By', 'Instruction Sheet', 'Order Number'];
const SHEET = [
  HEADER,
  // c1 | AppCake: two rows; the later Incoming Date says DELIVERED.
  ['c1', 'AppCake', 'Delivered', '11/20/2026', '$999', 'Tech Squad', 'https://doc/new', 'ORD-9'],
  ['c1', 'AppCake', 'WIP', '11/02/2026', '$100', '', '', ''],
  // c2 | Pixel: a portal-made (maintenance) project; the sheet must not move it.
  ['c2', 'Pixel', 'Delivered', '11/21/2026', '$50', 'Tech Squad', 'https://doc/x', ''],
  // c3 | Nova: not in the portal; nothing is created.
  ['c3', 'Nova', 'WIP', '11/22/2026', '$70', 'Tech Squad', 'https://doc/y', ''],
  // c4 | Same: status already matches.
  ['c4', 'Same', 'WIP', '11/22/2026', '$70', '', '', ''],
];

const project = (id: string, key: string, status: string, origin: 'KAM' | 'PORTAL') => ({
  id,
  projectKey: key,
  status,
  origin,
  createdAt: new Date('2026-11-01'),
  totalValueCents: BigInt(25000),
  instructionUrl: null,
  teamId: null,
  deliveredBy: null,
  orderNumber: null,
  name: `${key} | $250`,
});

beforeEach(async () => {
  invalidateOrgTree();
  await resetWebhookLimit();
  counter.clear();
  clock = Date.parse('2026-12-01T04:40:00.000Z');
  counters.creates = 0;
  readTab.mockReset();
  readTab.mockResolvedValue(SHEET.map((r) => [...r]));
  db.source = { id: 'src-1', month: new Date('2026-12-01'), spreadsheetId: 'sheet', tabName: 'Dec', lastSyncAt: null, lastError: null };
  db.projects = [
    project('proj-1', 'c1|appcake', 'WIP', 'KAM'),
    project('proj-2', 'c2|pixel', 'MAINTENANCE', 'PORTAL'),
    project('proj-4', 'c4|same', 'WIP', 'KAM'),
  ];
  db.events = [];
  db.runs = [];
  db.updates = [];
  db.users = [SALES_MEMBER, SALES_LEAD, OPS_LEAD, OPS_MANAGER, OPS_MEMBER, OPS_HEAD].map((id) => person(id));
  db.users.push(person(ADMIN, 'SUPER_ADMIN'), person(ADMIN2, 'SUPER_ADMIN'), person(VIEWER, 'VIEWER'));
  db.members = {
    [SALES_MEMBER]: [{ unitId: 'sales-team', position: 'MEMBER' }],
    [SALES_LEAD]: [{ unitId: 'sales-team', position: 'HEAD' }],
    [OPS_LEAD]: [{ unitId: 'ops-team', position: 'HEAD' }],
    [OPS_MANAGER]: [{ unitId: 'ops-line', position: 'HEAD' }],
    [OPS_HEAD]: [{ unitId: 'ops-dept', position: 'HEAD' }],
    [OPS_MEMBER]: [{ unitId: 'ops-team', position: 'MEMBER' }],
  };
});

describe('status-only sync', () => {
  it('changes only the status of KAM projects, by the latest Incoming Date', async () => {
    const res = await now(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(1);
    expect(typeof res.body.data.syncedAt).toBe('string');
    expect(res.body.message).toBe('Status synced. 1 project changed.');

    expect(db.projects.find((x) => x.id === 'proj-1')!.status).toBe('DELIVERED');
    // Nothing but the status (and the activity stamp a status change always sets) is written.
    expect(db.updates).toHaveLength(1);
    expect(Object.keys(db.updates[0].data).sort()).toEqual(['status', 'workActivityAt']);
    const p1 = db.projects.find((x) => x.id === 'proj-1')!;
    expect(p1.totalValueCents).toBe(BigInt(25000));
    expect(p1.instructionUrl).toBeNull();
    expect(p1.teamId).toBeNull();
    expect(p1.orderNumber).toBeNull();

    expect(db.events).toEqual([expect.objectContaining({ projectId: 'proj-1', type: 'KAM_STATUS', meta: { from: 'WIP', to: 'DELIVERED' } })]);
    expect(db.source!.lastSyncAt).toBeInstanceOf(Date);
    expect(db.runs).toEqual([expect.objectContaining({ ok: true, trigger: 'MANUAL', userId: ADMIN, created: 0, filled: 1 })]);
  });

  it('leaves portal-made projects alone', async () => {
    await now(ADMIN);
    expect(db.projects.find((x) => x.id === 'proj-2')!.status).toBe('MAINTENANCE');
    expect(db.updates.some((u) => u.id === 'proj-2')).toBe(false);
  });

  it('creates nothing for rows not in the portal', async () => {
    await now(ADMIN);
    expect(counters.creates).toBe(0);
    expect(db.projects).toHaveLength(3);
  });

  it('reads only the current tab', async () => {
    await now(ADMIN);
    expect(readTab).toHaveBeenCalledTimes(1);
    expect(readTab).toHaveBeenCalledWith('sheet', 'Dec');
  });
});

describe('who may sync status', () => {
  it('ADR 0082: allows Super Admin only', async () => {
    for (const who of [ADMIN]) {
      counter.clear();
      expect((await now(who)).status, who).toBe(200);
      expect((await status(who)).body.data.canSyncStatus, who).toBe(true);
    }
  });

  it('refuses Sales, Operation Leads, Managers, members and the Viewer', async () => {
    for (const who of [SALES_MEMBER, SALES_LEAD, OPS_LEAD, OPS_MANAGER, OPS_HEAD, OPS_MEMBER, VIEWER]) {
      expect((await now(who)).status, who).toBe(403);
      expect((await status(who)).body.data.canSyncStatus, who).toBe(false);
    }
    expect(readTab).not.toHaveBeenCalled();
  });

  it('answers 401 with no login', async () => {
    expect((await request(app).post('/api/v1/sync/status-now')).status).toBe(401);
  });

  it('the full sync route is gone', async () => {
    expect((await request(app).post('/api/v1/sync/run').set('Authorization', auth(ADMIN))).status).toBe(404);
  });
});

describe('the shared 5-minute slot', () => {
  it('holds across two Super Admins and says when it frees, in Dhaka time', async () => {
    expect((await now(ADMIN)).status).toBe(200);
    clock += 60_000;
    const second = await now(ADMIN2);
    expect(second.status).toBe(429);
    expect(second.body.message).toBe('Synced at 10:40. You can sync again at 10:45.');
    expect(readTab).toHaveBeenCalledTimes(1);

    const s = await status(OPS_LEAD);
    expect(s.body.data.nextAllowedAt).toBe(new Date(Date.parse('2026-12-01T04:45:00.000Z')).toISOString());
    clock += 4 * 60_000;
    expect((await status(OPS_LEAD)).body.data.nextAllowedAt).toBeNull();
    expect((await now(ADMIN2)).status).toBe(200);
  });

  it('a manual run just before counts for the job, which still looks for new orders', async () => {
    newOrders.mockClear();
    expect((await now(ADMIN)).status).toBe(200);
    clock += 60_000;
    await kamAutoSync();
    expect(readTab).toHaveBeenCalledTimes(1);
    // ADR 0120: the button's run looked for new orders too, and the job looks again.
    expect(newOrders).toHaveBeenCalledTimes(2);
    clock += 4 * 60_000;
    await kamAutoSync();
    expect(readTab).toHaveBeenCalledTimes(2);
    expect(db.runs.at(-1)).toEqual(expect.objectContaining({ trigger: 'SCHEDULE', ok: true }));
  });

  it('the webhook uses the same slot', async () => {
    expect((await now(ADMIN)).status).toBe(200);
    const hook = await request(app).post('/api/v1/sync/webhook').set('X-Sync-Secret', 'test_sync_secret');
    expect(hook.status).toBe(202);
    expect(hook.body.data).toEqual({ ran: false, changed: 0 });
    expect(readTab).toHaveBeenCalledTimes(1);
  });
});

describe('sheet down and no tab', () => {
  it('answers 503, writes nothing and frees the slot', async () => {
    readTab.mockRejectedValueOnce(new Error('socket hang up'));
    const res = await now(ADMIN);
    expect(res.status).toBe(503);
    expect(res.body.message).toBe('KAM sheet not reachable, try again later.');
    expect(db.updates).toHaveLength(0);
    expect(db.source!.lastSyncAt).toBeNull();
    expect(db.runs).toEqual([expect.objectContaining({ ok: false, message: 'socket hang up' })]);

    expect((await status(SALES_MEMBER)).body.data.nextAllowedAt).toBeNull();
    expect((await now(ADMIN)).status).toBe(200);
  });

  it('a failed job run also frees the slot for the next check', async () => {
    readTab.mockRejectedValueOnce(new Error('timeout'));
    await kamAutoSync();
    expect(counter.size).toBe(0);
    await kamAutoSync();
    expect(readTab).toHaveBeenCalledTimes(2);
  });

  it('answers 409 when no tab is set for this month', async () => {
    db.source = null;
    const res = await now(ADMIN);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('No KAM sheet is set for this month yet.');
    expect(counter.size).toBe(0);
  });
});

// Runs against the dev database from .env: two store clients stand for the API and the worker processes.
describe('slot in rate_limit_counters', () => {
  const real = createTestPrisma();
  const key = `test:kam-status:${crypto.randomUUID()}`;
  afterAll(async () => {
    await new PgRateLimitStore(real).reset(key);
    await real.$disconnect();
  });

  it('one slot per 5 minutes across two store clients; freeing it lets the other take it', async () => {
    const api = new PgRateLimitStore(real);
    const worker = new PgRateLimitStore(real);
    const first = await takeStatusSlot(api, key);
    expect(first.ok).toBe(true);
    const second = await takeStatusSlot(worker, key);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.nextAt.getTime() - second.syncedAt.getTime()).toBe(STATUS_SYNC_WINDOW_MS);
    expect(await statusSlotFreeAt(worker, key)).toBeInstanceOf(Date);

    await freeStatusSlot(api, key);
    expect(await statusSlotFreeAt(worker, key)).toBeNull();
    expect((await takeStatusSlot(worker, key)).ok).toBe(true);
    expect((await takeStatusSlot(api, key)).ok).toBe(false);
  });
});
