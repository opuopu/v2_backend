import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, readTab } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    source: null as Row | null,
  };
  const readTab = vi.fn(async (_id: string, _tab: string): Promise<string[][]> => [['Client User ID', 'Profile Name']]);
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? { ...u, memberships: db.members[u.id] ?? [], toolPermissions: [], complaintManager: null }
          : null;
      },
    },
    orgUnit: {
      findMany: async () => [
        { id: 'sales-dept', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: 'ops-dept', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
        { id: 'team-1', type: 'TEAM', departmentKind: null, parentId: 'ops-dept', isActive: true },
      ],
    },
    sheetSource: { findFirst: async () => db.source, update: async ({ data }: Row) => Object.assign(db.source!, data) },
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    $executeRaw: async () => 0,
    project: { findMany: async () => [] },
    syncRun: { create: async () => ({}) },
    // ADR 0151: the Delivered By switch, never set here (on).
    appSetting: { findUnique: async () => null },
  };
  return { db, fake, readTab };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/google/readTab', () => ({ readSheetTab: readTab, sheetCells: undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { resetWebhookLimit } from '../../src/modules/Sync/sync.service';
import { useStatusSlotStore } from '../../src/modules/Sync/kam.status';
import { MemoryRateLimitStore } from '../../src/lib/rateLimiter';

// ADR 0058: the webhook runs the status sync under the shared slot. A fresh slot per test; peek is unused here.
let slot = new MemoryRateLimitStore();
useStatusSlotStore({
  increment: (k, w) => slot.increment(k, w),
  decrement: (k) => slot.decrement(k),
  reset: (k) => slot.reset(k),
  peek: async () => null,
});

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HEAD = p(1);
const MEMBER = p(2);
const ADMIN = p(3);
const VIEWER = p(4);
const SALES_HEAD = p(5);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole: string) => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const status = (as: string) => request(app).get('/api/v1/sync/status').set('Authorization', auth(as));
const hook = (secret?: string) => {
  const r = request(app).post('/api/v1/sync/webhook');
  return secret === undefined ? r : r.set('X-Sync-Secret', secret);
};

const NOW = Date.now();

beforeEach(async () => {
  invalidateOrgTree();
  await resetWebhookLimit();
  slot = new MemoryRateLimitStore();
  readTab.mockClear();
  db.source = {
    month: new Date('2026-11-01'),
    tabName: 'Nov',
    lastSyncAt: new Date(NOW - 60_000),
    lastError: 'Missing required column(s): Delivered By',
  };
  db.users = [
    person(HEAD, 'USER'),
    person(MEMBER, 'USER'),
    person(ADMIN, 'SUPER_ADMIN'),
    person(VIEWER, 'VIEWER'),
    person(SALES_HEAD, 'USER'),
  ];
  db.members = {
    [HEAD]: [{ unitId: 'ops-dept', position: 'HEAD' }],
    [SALES_HEAD]: [{ unitId: 'sales-dept', position: 'HEAD' }],
    [MEMBER]: [{ unitId: 'team-1', position: 'MEMBER' }],
  };
});

describe('webhook', () => {
  it('runs the status sync with the right secret', async () => {
    const res = await hook('test_sync_secret');
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ ran: true, changed: 0 });
    expect(readTab).toHaveBeenCalledTimes(1);
  });

  it('answers 401 for a wrong, empty or missing secret and reads nothing', async () => {
    for (const secret of ['nope', '', undefined]) expect((await hook(secret)).status).toBe(401);
    expect(readTab).not.toHaveBeenCalled();
  });

  it('throttles repeated calls; the shared slot lets only the first one read the sheet', async () => {
    for (let i = 0; i < 6; i++) expect((await hook('test_sync_secret')).status).toBe(202);
    expect((await hook('test_sync_secret')).status).toBe(429);
    expect(readTab).toHaveBeenCalledTimes(1);
  });
});

describe('sync status', () => {
  it('ADR 0082: an old sync time is not stale (no automatic sync); never synced is', async () => {
    expect((await status(MEMBER)).body.data.stale).toBe(false);
    db.source!.lastSyncAt = new Date(NOW - 3 * 24 * 60 * 60_000);
    expect((await status(MEMBER)).body.data.stale).toBe(false);
    db.source!.lastSyncAt = null;
    expect((await status(MEMBER)).body.data.stale).toBe(true);
  });

  it('shows the error text only to Super Admin and the Sales Head', async () => {
    const member = (await status(MEMBER)).body.data;
    expect(member.lastError).toBeUndefined();
    expect(member.tabName).toBeUndefined();
    expect((await status(ADMIN)).body.data.lastError).toContain('Delivered By');
    expect((await status(SALES_HEAD)).body.data.lastError).toContain('Delivered By');
  });

  it('works with no sheet registered', async () => {
    db.source = null;
    expect((await status(MEMBER)).body.data).toMatchObject({ registered: false, stale: true });
  });

  it('needs a login', async () => {
    expect((await request(app).get('/api/v1/sync/status')).status).toBe(401);
  });
});
