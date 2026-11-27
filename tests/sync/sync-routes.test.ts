import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, enqueueJob } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    source: null as Row | null,
  };
  const enqueueJob = vi.fn(async (_name: string) => true);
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
    sheetSource: { findFirst: async () => db.source },
  };
  return { db, fake, enqueueJob };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { webhookRateLimitStore } from '../../src/modules/Sync/sync.service';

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
const run = (as: string) => request(app).post('/api/v1/sync/run').set('Authorization', auth(as));
const status = (as: string) => request(app).get('/api/v1/sync/status').set('Authorization', auth(as));
const hook = (secret?: string) => {
  const r = request(app).post('/api/v1/sync/webhook');
  return secret === undefined ? r : r.set('X-Sync-Secret', secret);
};

const NOW = Date.now();

beforeEach(() => {
  invalidateOrgTree();
  webhookRateLimitStore.clear();
  enqueueJob.mockClear();
  enqueueJob.mockResolvedValue(true);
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

describe('sync now', () => {
  it('queues a run for a Head', async () => {
    const res = await run(HEAD);
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ queued: true });
    expect(enqueueJob).toHaveBeenCalledWith('kamSync');
  });

  it('says so when a run is already waiting', async () => {
    enqueueJob.mockResolvedValue(false);
    const res = await run(HEAD);
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ queued: false });
  });

  it('refuses everyone who is not a Head, and the Viewer', async () => {
    for (const who of [MEMBER, VIEWER]) expect((await run(who)).status).toBe(403);
    expect((await request(app).post('/api/v1/sync/run')).status).toBe(401);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses Super Admin until the open question U-20 is decided', async () => {
    expect((await run(ADMIN)).status).toBe(403);
  });

  it('answers 409 when no sheet is registered', async () => {
    db.source = null;
    expect((await run(HEAD)).status).toBe(409);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('webhook', () => {
  it('queues a run with the right secret', async () => {
    const res = await hook('test_sync_secret');
    expect(res.status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it('answers 401 for a wrong, empty or missing secret and queues nothing', async () => {
    for (const secret of ['nope', '', undefined]) expect((await hook(secret)).status).toBe(401);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('throttles repeated calls', async () => {
    for (let i = 0; i < 6; i++) expect((await hook('test_sync_secret')).status).toBe(202);
    expect((await hook('test_sync_secret')).status).toBe(429);
    expect(enqueueJob).toHaveBeenCalledTimes(6);
  });
});

describe('sync status', () => {
  it('flags data older than 10 minutes as stale', async () => {
    expect((await status(MEMBER)).body.data.stale).toBe(false);
    db.source!.lastSyncAt = new Date(NOW - 11 * 60_000);
    expect((await status(MEMBER)).body.data.stale).toBe(true);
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
