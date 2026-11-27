import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, broadcastMock } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    units: [] as Row[],
    profiles: [] as Row[],
    queues: [] as Row[],
    links: [] as Row[],
    sellers: [] as string[],
    notes: [] as Row[],
    lastWhere: null as Row | null,
    failCreateOnce: false,
  };
  let seq = 0;
  const uid = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const userRow = (id: string | null) =>
    id ? { id, employeeId: `E-${id.slice(-3)}`, fullName: `User ${id.slice(-3)}`, designation: null, memberships: [] } : null;
  const shape = (q: Row) => ({
    ...q,
    profile: db.profiles.find((p) => p.id === q.profileId) ?? null,
    serviceLine: db.units.find((u) => u.id === q.serviceLineId) ? { id: q.serviceLineId, name: 'Line' } : null,
    requestedBy: userRow(q.requestedById),
    assignedTo: userRow(q.assignedToId ?? null),
    links: db.links.filter((l) => l.queueId === q.id),
  });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { ...u, memberships: db.members[u.id] ?? [], toolPermissions: [], complaintManager: null } : null;
      },
    },
    orgUnit: { findMany: async () => db.units },
    profile: {
      findMany: async ({ where }: Row) =>
        db.profiles.filter((p) => p.name.toLowerCase() === String(where.name.equals).toLowerCase()),
    },
    stationAssignmentProfile: {
      findMany: async ({ where }: Row) =>
        where.profileId
          ? db.sellers.map((userId) => ({ assignment: { userId } }))
          : db.stationProfiles?.(where) ?? [],
    },
    queue: {
      findUnique: async ({ where }: Row) =>
        db.queues.find((q) => (where.id ? q.id === where.id : q.queueKey === where.queueKey)) ?? null,
      findFirst: async ({ where }: Row) =>
        db.queues
          .filter(
            (q) =>
              (!where.requestedById || q.requestedById === where.requestedById) &&
              q.clientName.toLowerCase() === where.clientName.equals.toLowerCase() &&
              (q.serviceLineId ?? null) === where.serviceLineId &&
              q.createdAt >= where.createdAt.gte,
          )
          .map((q) => ({ createdAt: q.createdAt, requestedBy: { fullName: `User ${q.requestedById.slice(-3)}` } }))[0] ?? null,
      create: async ({ data }: Row) => {
        if (db.failCreateOnce) {
          db.failCreateOnce = false;
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = { id: uid(), status: 'REQUESTED', createdAt: new Date(), updatedAt: new Date(), assignedToId: null, ...data };
        db.queues.push(row);
        return shape(row);
      },
      update: async ({ where, data }: Row) => {
        const q = db.queues.find((x) => x.id === where.id)!;
        Object.assign(q, data, { updatedAt: new Date() });
        return shape(q);
      },
      delete: async ({ where }: Row) => {
        db.queues = db.queues.filter((q) => q.id !== where.id);
        db.links = db.links.filter((l) => l.queueId !== where.id);
      },
      findMany: async ({ where }: Row) => {
        db.lastWhere = where;
        if (where.status === 'GIVEN') {
          return db.queues.filter((q) => q.status === 'GIVEN' && q.updatedAt <= where.updatedAt.lte).map((q) => ({ id: q.id }));
        }
        return db.queues.map(shape);
      },
      count: async ({ where }: Row) => {
        const s = JSON.stringify(where);
        if (s.includes('"status":"REQUESTED"') && where.AND) {
          return db.queues.filter((q) => q.status === 'REQUESTED').length;
        }
        if (s.includes('"status":"GIVEN"') && where.AND) return db.queues.filter((q) => q.status === 'GIVEN').length;
        if (where.status === 'REQUESTED') {
          return db.queues.filter((q) => q.status === 'REQUESTED' && where.profileId.in.includes(q.profileId)).length;
        }
        return db.queues.length;
      },
      deleteMany: async ({ where }: Row) => {
        const before = db.queues.length;
        db.queues = db.queues.filter((q) => !(where.id.in.includes(q.id) && q.status === where.status));
        return { count: before - db.queues.length };
      },
    },
    queueLink: {
      deleteMany: async ({ where }: Row) => {
        const ids: string[] = where.queueId.in ?? [where.queueId];
        db.links = db.links.filter((l) => !ids.includes(l.queueId));
      },
      createMany: async ({ data }: Row) => {
        for (const d of data) db.links.push({ id: uid(), createdAt: new Date(), ...d });
      },
    },
    notification: {
      createManyAndReturn: async ({ data }: Row) =>
        data.map((d: Row) => {
          const row = { id: BigInt(db.notes.length + 1), createdAt: new Date(), ...d };
          db.notes.push(row);
          return row;
        }),
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(fake),
  };
  return { db, fake, broadcastMock: vi.fn(async () => undefined) };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/realtime', () => ({
  broadcast: broadcastMock,
  disconnect: vi.fn(),
  personalChannel: (id: string) => `personal:${id}`,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { cleanupQueues } from '../../src/modules/Queue/queue.service';

const n = (k: number, p = 2) => `${p}0000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
const SALES = n(1, 5);
const SALES_TEAM = n(2, 5);
const OPS = n(3, 5);
const LINE = n(4, 5);
const TEAM = n(5, 5);
const P1 = n(1, 6);

const OPS1 = n(1); // operation member
const OPS2 = n(2); // operation member, same line
const OPS_LEAD = n(3); // head of TEAM
const SELLER = n(4);
const SELLER2 = n(5);
const SA = n(6);
const VIEWER = n(7);
const NOBODY = n(8); // no department

const token = (id: string) => `Bearer ${jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER') => ({ id, systemRole, accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null });
const unit = (id: string, type: string, parentId: string | null, departmentKind: string | null = null) => ({
  id,
  type,
  departmentKind,
  parentId,
  isActive: true,
});
const api = (as: string) => ({
  get: (p = '') => request(app).get(`/api/v1/queues${p}`).set('Authorization', token(as)),
  post: (p: string, b: object = {}) => request(app).post(`/api/v1/queues${p}`).set('Authorization', token(as)).send(b),
  patch: (p: string, b: object) => request(app).patch(`/api/v1/queues${p}`).set('Authorization', token(as)).send(b),
  del: (p: string) => request(app).delete(`/api/v1/queues${p}`).set('Authorization', token(as)),
});
const body = (over: object = {}) => ({ profileName: 'APP_One', clientName: 'Acme', message: 'Need links', ...over });
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  invalidateOrgTree();
  broadcastMock.mockClear();
  db.queues = [];
  db.links = [];
  db.notes = [];
  db.sellers = [SELLER];
  db.lastWhere = null;
  db.failCreateOnce = false;
  db.units = [
    unit(SALES, 'DEPARTMENT', null, 'SALES'),
    unit(SALES_TEAM, 'TEAM', SALES),
    unit(OPS, 'DEPARTMENT', null, 'OPERATION'),
    unit(LINE, 'SERVICE_LINE', OPS),
    unit(TEAM, 'TEAM', LINE),
  ];
  db.profiles = [{ id: P1, name: 'app_one', isActive: true }];
  db.users = [OPS1, OPS2, OPS_LEAD, SELLER, SELLER2, NOBODY].map((id) => person(id));
  db.users.push(person(SA, 'SUPER_ADMIN'), person(VIEWER, 'VIEWER'));
  db.members = {
    [OPS1]: [{ unitId: TEAM, position: 'MEMBER' }],
    [OPS2]: [{ unitId: TEAM, position: 'MEMBER' }],
    [OPS_LEAD]: [{ unitId: TEAM, position: 'HEAD' }],
    [SELLER]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
    [SELLER2]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
  };
});
afterEach(() => vi.restoreAllMocks());

describe('create', () => {
  it('lets Operation, Sales and a Super Admin request, and nobody else', async () => {
    expect((await api(OPS1).post('/', body({ clientName: 'A' }))).status).toBe(201);
    expect((await api(SELLER).post('/', body({ clientName: 'B' }))).status).toBe(201);
    expect((await api(SA).post('/', body({ clientName: 'C' }))).status).toBe(201);
    expect((await api(NOBODY).post('/', body())).status).toBe(403);
    expect((await api(VIEWER).post('/', body())).status).toBe(403);
    expect(db.queues).toHaveLength(3);
  });

  it('saves a QU- key, the line, and notifies the profile sales members after commit', async () => {
    const res = await api(OPS1).post('/', body());
    expect(res.body.data.queueKey).toMatch(/^QU-\d{6}$/);
    expect(db.queues[0]).toMatchObject({ serviceLineId: LINE, requestedById: OPS1, profileId: P1 });
    expect(db.notes.map((x) => [x.recipientId, x.type])).toEqual([[SELLER, 'QUEUE_REQUESTED']]);
    expect(broadcastMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(res.body)).not.toMatch(/email|password|phone/i);
  });

  it('notifies nobody when no sales member has the profile', async () => {
    db.sellers = [];
    await api(OPS1).post('/', body());
    expect(db.notes).toHaveLength(0);
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  it('refuses an unknown or inactive profile and bad input', async () => {
    expect((await api(OPS1).post('/', body({ profileName: 'ghost' }))).status).toBe(400);
    db.profiles[0].isActive = false;
    expect((await api(OPS1).post('/', body())).status).toBe(400);
    db.profiles[0].isActive = true;
    expect((await api(OPS1).post('/', body({ clientName: ' ' }))).status).toBe(400);
    expect((await api(OPS1).post('/', body({ message: '' }))).status).toBe(400);
  });

  it('blocks the same client on the same line within 5 hours, line-wide for Operation', async () => {
    expect((await api(OPS1).post('/', body())).status).toBe(201);
    const dup = await api(OPS2).post('/', body({ clientName: 'ACME' }));
    expect(dup.status).toBe(409);
    expect(dup.body.message).toContain('already requested by');
    expect(db.queues).toHaveLength(1);
    db.queues[0].createdAt = new Date(Date.now() - 5 * HOUR - 60_000);
    expect((await api(OPS2).post('/', body())).status).toBe(201);
  });

  it('keeps the lock per person for Sales', async () => {
    expect((await api(SELLER).post('/', body())).status).toBe(201);
    expect((await api(SELLER).post('/', body())).status).toBe(409);
    expect((await api(SELLER2).post('/', body())).status).toBe(201);
  });

  it('picks a new key when the first one is taken, and retries when two requests collide', async () => {
    db.queues.push({ id: n(50, 7), queueKey: 'QU-100000', clientName: 'x', requestedById: OPS1, createdAt: new Date(0), updatedAt: new Date(0), status: 'GIVEN' });
    const rnd = vi.spyOn(Math, 'random');
    rnd.mockReturnValueOnce(0).mockReturnValue(0.5); // QU-100000 exists, then QU-550000
    const res = await api(OPS1).post('/', body());
    expect(res.body.data.queueKey).toBe('QU-550000');
    rnd.mockRestore();

    db.failCreateOnce = true;
    const retried = await api(OPS1).post('/', body({ clientName: 'Other' }));
    expect(retried.status).toBe(201);
  });
});

describe('edit and delete', () => {
  it('only the requester changes a REQUESTED queue', async () => {
    const id = (await api(OPS1).post('/', body())).body.data.id;
    expect((await api(OPS1).patch(`/${id}`, body({ message: 'Updated' }))).body.data.message).toBe('Updated');
    for (const as of [OPS2, OPS_LEAD, SA, SELLER]) {
      expect((await api(as).patch(`/${id}`, body())).status).toBe(403);
      expect((await api(as).del(`/${id}`)).status).toBe(403);
    }
    expect((await api(OPS1).del(`/${id}`)).status).toBe(200);
    expect(db.queues).toHaveLength(0);
  });

  it('refuses editing once the queue is GIVEN, and 404s unknown ids', async () => {
    const id = (await api(OPS1).post('/', body())).body.data.id;
    db.queues[0].status = 'GIVEN';
    expect((await api(OPS1).patch(`/${id}`, body())).status).toBe(400);
    expect((await api(OPS1).patch(`/${n(99, 7)}`, body())).status).toBe(404);
    expect((await api(OPS1).del(`/${n(99, 7)}`)).status).toBe(404);
  });
});

describe('submit links', () => {
  it('lets Sales give links: replaces them, marks GIVEN, tells the requester', async () => {
    const id = (await api(OPS1).post('/', body())).body.data.id;
    broadcastMock.mockClear();
    db.notes = [];
    const links = [{ title: 'Doc', url: 'https://example.com/a' }];
    expect((await api(SELLER).post(`/${id}/links`, { links })).status).toBe(200);
    const res = await api(SELLER).post(`/${id}/links`, { links: [{ title: 'New', url: 'https://example.com/b' }] });
    expect(res.body.data).toMatchObject({ status: 'GIVEN', assignedTo: { id: SELLER } });
    expect(db.links.map((l) => l.title)).toEqual(['New']);
    expect(db.notes.map((x) => [x.recipientId, x.type])).toEqual([
      [OPS1, 'QUEUE_GIVEN'],
      [OPS1, 'QUEUE_GIVEN'],
    ]);
  });

  it('refuses Operation, a Viewer and anyone outside Sales', async () => {
    const id = (await api(OPS1).post('/', body())).body.data.id;
    const links = [{ title: 'Doc', url: 'https://example.com/a' }];
    for (const as of [OPS1, OPS_LEAD, VIEWER, NOBODY]) expect((await api(as).post(`/${id}/links`, { links })).status).toBe(403);
    expect(db.queues[0].status).toBe('REQUESTED');
  });

  it('refuses empty lists and non-http links', async () => {
    const id = (await api(OPS1).post('/', body())).body.data.id;
    expect((await api(SELLER).post(`/${id}/links`, { links: [] })).status).toBe(400);
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'not a url']) {
      expect((await api(SELLER).post(`/${id}/links`, { links: [{ title: 't', url }] })).status).toBe(400);
    }
  });
});

describe('list and pending count', () => {
  it('limits Operation to their own queues, and a head to their people', async () => {
    await api(OPS1).get();
    expect(db.lastWhere!.AND[0]).toEqual({ OR: [{ requestedById: OPS1 }] });
    await api(OPS_LEAD).get();
    const or = db.lastWhere!.AND[0].OR;
    expect(or[0]).toEqual({ requestedById: OPS_LEAD });
    expect(or[1].requestedBy.memberships.some.unitId.in).toContain(TEAM);
    expect(or[1].requestedBy.memberships.some.unitId.in).not.toContain(OPS);
  });

  it('shows Sales, a Super Admin and a Viewer everything, and refuses others', async () => {
    for (const as of [SELLER, SA, VIEWER]) {
      expect((await api(as).get()).status).toBe(200);
      expect(db.lastWhere!.AND[0]).toEqual({});
    }
    expect((await api(NOBODY).get()).status).toBe(403);
  });

  it('caps the page size at 100 and returns the counts', async () => {
    await api(OPS1).post('/', body());
    const res = await api(SELLER).get('?limit=500&status=REQUESTED');
    expect(res.body.meta.limit).toBe(100);
    expect(res.body.meta.counts).toEqual({ all: 1, requested: 1, given: 0 });
  });

  it('counts open requests for the profiles on a sales station only', async () => {
    await api(OPS1).post('/', body());
    db.stationProfiles = () => [{ profileId: P1 }];
    expect((await api(SELLER).get('/pending-count')).body.data.count).toBe(1);
    expect((await api(OPS1).get('/pending-count')).body.data.count).toBe(0);
    expect((await api(SA).get('/pending-count')).body.data.count).toBe(0);
    db.stationProfiles = () => [];
    expect((await api(SELLER).get('/pending-count')).body.data.count).toBe(0);
  });

  it('checks a typed profile name', async () => {
    expect((await api(OPS1).post('/validate-profile', { value: ' APP_ONE ' })).body.data.profileId).toBe(P1);
    expect((await api(OPS1).post('/validate-profile', { value: 'ghost' })).status).toBe(400);
    expect((await api(NOBODY).post('/validate-profile', { value: 'app_one' })).status).toBe(403);
  });
});

describe('queueCleanup job', () => {
  const queue = (status: string, ageHours: number, id: string) => ({
    id,
    queueKey: id,
    clientName: 'x',
    requestedById: OPS1,
    status,
    createdAt: new Date(Date.now() - ageHours * HOUR),
    updatedAt: new Date(Date.now() - ageHours * HOUR),
  });

  it('removes only GIVEN queues older than 48 hours, with their links', async () => {
    db.queues = [
      queue('GIVEN', 49, 'old-given'),
      queue('GIVEN', 47, 'new-given'),
      queue('REQUESTED', 100, 'old-requested'),
    ];
    db.links = [
      { id: 'l1', queueId: 'old-given', title: 'a', url: 'https://a.test' },
      { id: 'l2', queueId: 'new-given', title: 'b', url: 'https://b.test' },
    ];
    expect(await cleanupQueues()).toBe(1);
    expect(db.queues.map((q) => q.id)).toEqual(['new-given', 'old-requested']);
    expect(db.links.map((l) => l.id)).toEqual(['l2']);
  });

  it('does nothing when nothing is stale', async () => {
    db.queues = [queue('GIVEN', 1, 'fresh')];
    expect(await cleanupQueues()).toBe(0);
    expect(db.queues).toHaveLength(1);
  });

  it('is registered every 2 hours in Asia/Dhaka by the queue module', async () => {
    const { clearJobs } = await import('../../src/jobs/registry');
    clearJobs();
    vi.resetModules();
    await import('../../src/modules/Queue/queue.job');
    const { getJobs } = await import('../../src/jobs/registry');
    const job = getJobs().find((j) => j.name === 'queueCleanup')!;
    expect(job.cron).toBe('0 */2 * * *');
    expect(job.tz ?? 'Asia/Dhaka').toBe('Asia/Dhaka');
    expect(job.singleton).toBe(true);
  });
});
