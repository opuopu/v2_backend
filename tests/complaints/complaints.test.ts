import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, broadcastMock } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    managers: [] as string[], // user ids
    complaints: [] as Row[],
    audits: [] as Row[],
    notes: [] as Row[],
    lastWhere: null as Row | null,
    failCreateOnce: false,
  };
  let seq = 0;
  const uid = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const userRow = (id: string | null) =>
    id ? { id, employeeId: `E-${id.slice(-3)}`, fullName: `User ${id.slice(-3)}`, designation: null, memberships: [] } : null;
  const shape = (c: Row) => ({ ...c, creator: userRow(c.creatorId), resolvedBy: userRow(c.resolvedById ?? null) });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? {
              ...u,
              memberships: [],
              toolPermissions: [],
              complaintManager: db.managers.includes(u.id) ? { id: 'm' } : null,
            }
          : null;
      },
    },
    orgUnit: { findMany: async () => [] },
    complaint: {
      findUnique: async ({ where }: Row) => {
        const c = db.complaints.find((x) => (where.id ? x.id === where.id : x.uniqueId === where.uniqueId));
        return c ? shape(c) : null;
      },
      findFirst: async ({ where }: Row) =>
        db.complaints.find((c) => c.supportingDocs.includes(where.supportingDocs.has)) ?? null,
      create: async ({ data }: Row) => {
        if (db.failCreateOnce) {
          db.failCreateOnce = false;
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = {
          id: uid(),
          status: 'OPEN',
          resolvedById: null,
          resolvedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        db.complaints.push(row);
        return shape(row);
      },
      update: async ({ where, data }: Row) => {
        const c = db.complaints.find((x) => x.id === where.id)!;
        Object.assign(c, data);
        return shape(c);
      },
      delete: async ({ where }: Row) => {
        db.complaints = db.complaints.filter((c) => c.id !== where.id);
      },
      findMany: async ({ where }: Row) => {
        db.lastWhere = where;
        return db.complaints
          .filter((c) => (!where.creatorId || c.creatorId === where.creatorId) && (!where.status || where.status.in.includes(c.status)))
          .map(shape);
      },
      count: async () => db.complaints.length,
    },
    complaintManager: {
      findMany: async () => db.managers.map((id) => ({ userId: id, createdAt: new Date(), user: userRow(id) })),
      findUnique: async ({ where }: Row) => (db.managers.includes(where.userId) ? { id: 'm' } : null),
      create: async ({ data }: Row) => {
        db.managers.push(data.userId);
      },
      delete: async ({ where }: Row) => {
        db.managers = db.managers.filter((id) => id !== where.userId);
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1n };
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
import { createDownloadUrl } from '../../src/modules/File/file.service';

const n = (k: number, p = 2) => `${p}0000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
const ALICE = n(1);
const BOB = n(2);
const MANAGER = n(3);
const SA = n(4);
const VIEWER = n(5);
const BLOCKED_TARGET = n(6);

const token = (id: string) => `Bearer ${jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER', accountStatus = 'ACTIVE') => ({
  id,
  systemRole,
  accountStatus,
  sessionVersion: 0,
  deletedAt: null,
});
const api = (as: string) => ({
  get: (p = '') => request(app).get(`/api/v1/complaints${p}`).set('Authorization', token(as)),
  post: (p: string, b: object = {}) => request(app).post(`/api/v1/complaints${p}`).set('Authorization', token(as)).send(b),
  patch: (p: string, b: object) => request(app).patch(`/api/v1/complaints${p}`).set('Authorization', token(as)).send(b),
  put: (p: string) => request(app).put(`/api/v1/complaints${p}`).set('Authorization', token(as)),
  del: (p: string) => request(app).delete(`/api/v1/complaints${p}`).set('Authorization', token(as)),
});
const body = (over: object = {}) => ({ subject: 'Late payment', priority: 'HIGH', message: '<p>Details</p>', supportingDocs: [], ...over });
const raise = async (as = ALICE, over: object = {}) => (await api(as).post('/', body(over))).body.data.id as string;

beforeEach(() => {
  invalidateOrgTree();
  broadcastMock.mockClear();
  db.complaints = [];
  db.audits = [];
  db.notes = [];
  db.lastWhere = null;
  db.failCreateOnce = false;
  db.managers = [MANAGER];
  db.users = [ALICE, BOB, MANAGER, BLOCKED_TARGET].map((id) => person(id));
  db.users.push(person(SA, 'SUPER_ADMIN'), person(VIEWER, 'VIEWER'));
  db.users.push(person(n(7), 'USER', 'BLOCKED'));
});
afterEach(() => vi.restoreAllMocks());

describe('raise and read', () => {
  it('lets any active user raise a complaint with a unique SC- number and audits it', async () => {
    const res = await api(ALICE).post('/', body());
    expect(res.status).toBe(201);
    expect(res.body.data.uniqueId).toMatch(/^SC-\d{6}$/);
    expect(res.body.data).toMatchObject({ status: 'OPEN', creator: { id: ALICE } });
    expect(db.audits[0]).toMatchObject({ entity: 'COMPLAINT', action: 'CREATE', actorId: ALICE });
    expect((await api(VIEWER).post('/', body())).status).toBe(403);
  });

  it('retries when two complaints pick the same number', async () => {
    db.failCreateOnce = true;
    expect((await api(ALICE).post('/', body())).status).toBe(201);
  });

  it('tells complaint managers, without the text, and the creator is not notified of their own', async () => {
    await api(ALICE).post('/', body({ message: '<p>very private</p>' }));
    expect(db.notes.map((x) => [x.recipientId, x.type])).toEqual([[MANAGER, 'COMPLAINT_CREATED']]);
    expect(JSON.stringify(db.notes.map((x) => x.payload))).not.toMatch(/private|Late payment/);
    expect(broadcastMock).toHaveBeenCalledTimes(1);
    db.notes = [];
    await api(MANAGER).post('/', body());
    expect(db.notes).toHaveLength(0);
  });

  it('cleans the message and refuses an over-long one', async () => {
    const res = await api(ALICE).post('/', body({ message: '<p>Hi</p><script>alert(1)</script>' }));
    expect(res.body.data.message).toBe('<p>Hi</p>');
    expect((await api(ALICE).post('/', body({ message: `<p>${'a'.repeat(2501)}</p>` }))).status).toBe(400);
    expect((await api(ALICE).post('/', body({ priority: 'URGENT' }))).status).toBe(400);
  });

  it('accepts only the caller own COMPLAINT_DOC keys', async () => {
    const own = `COMPLAINT_DOC/${ALICE}/${n(1, 8)}-proof.pdf`;
    const others = `COMPLAINT_DOC/${BOB}/${n(2, 8)}-proof.pdf`;
    const wrong = `CHAT_ATTACHMENT/${ALICE}/${n(3, 8)}-proof.pdf`;
    expect((await api(ALICE).post('/', body({ supportingDocs: [own] }))).status).toBe(201);
    expect((await api(ALICE).post('/', body({ supportingDocs: [others] }))).status).toBe(400);
    expect((await api(ALICE).post('/', body({ supportingDocs: [wrong] }))).status).toBe(400);
    expect((await api(ALICE).post('/', body({ supportingDocs: ['https://evil.test/x'] }))).status).toBe(400);
  });

  it('lets the creator read their own and list their own only', async () => {
    const mine = await raise(ALICE);
    await raise(BOB);
    expect((await api(ALICE).get(`/${mine}`)).status).toBe(200);
    const list = await api(ALICE).get('/me');
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].creator.id).toBe(ALICE);
  });

  it('keeps one person complaint from another, and from a non-manager', async () => {
    const id = await raise(ALICE);
    expect((await api(BOB).get(`/${id}`)).status).toBe(404);
    expect((await api(BOB).get('/')).status).toBe(403);
    expect((await api(VIEWER).get('/')).status).toBe(403);
    expect((await api(SA).get('/')).status).toBe(403); // U-34: refused until decided
    expect((await api(SA).get(`/${id}`)).status).toBe(404);
  });

  it('lets a complaint manager list and read all, with status filters and no private user fields', async () => {
    const id = await raise(ALICE);
    await raise(BOB);
    const all = await api(MANAGER).get('/?status=OPEN&status=IN_PROGRESS');
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(2);
    expect(db.lastWhere!.status).toEqual({ in: ['OPEN', 'IN_PROGRESS'] });
    expect((await api(MANAGER).get(`/${id}`)).status).toBe(200);
    expect(JSON.stringify(all.body)).not.toMatch(/email|password|phone/i);
  });

  it('caps the page size at 50', async () => {
    const res = await api(MANAGER).get('/?limit=500');
    expect(res.body.meta.limit).toBe(50);
  });
});

describe('status and delete', () => {
  it('lets only a manager change the status, and logs it', async () => {
    const id = await raise(ALICE);
    for (const as of [ALICE, BOB, SA]) expect((await api(as).patch(`/${id}/status`, { status: 'RESOLVED' })).status).toBe(403);
    db.audits = [];
    db.notes = [];
    const res = await api(MANAGER).patch(`/${id}/status`, { status: 'IN_PROGRESS' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'IN_PROGRESS', resolvedBy: null, resolvedAt: null });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({
      entity: 'COMPLAINT',
      action: 'STATUS_CHANGE',
      actorId: MANAGER,
      changes: { before: { status: 'OPEN' }, after: { status: 'IN_PROGRESS' } },
    });
    expect(db.notes.map((x) => [x.recipientId, x.type])).toEqual([[ALICE, 'COMPLAINT_STATUS_CHANGED']]);
  });

  it('records who closed it, and refuses further changes', async () => {
    const id = await raise(ALICE);
    const res = await api(MANAGER).patch(`/${id}/status`, { status: 'RESOLVED' });
    expect(res.body.data.resolvedBy.id).toBe(MANAGER);
    expect(res.body.data.resolvedAt).toBeTruthy();
    expect((await api(MANAGER).patch(`/${id}/status`, { status: 'OPEN' })).status).toBe(400);
  });

  it('refuses the same status, a bad status and an unknown complaint', async () => {
    const id = await raise(ALICE);
    expect((await api(MANAGER).patch(`/${id}/status`, { status: 'OPEN' })).status).toBe(400);
    expect((await api(MANAGER).patch(`/${id}/status`, { status: 'DONE' })).status).toBe(400);
    expect((await api(MANAGER).patch(`/${n(99, 7)}/status`, { status: 'RESOLVED' })).status).toBe(404);
  });

  it('lets only the creator delete, and audits it', async () => {
    const id = await raise(ALICE);
    for (const as of [BOB, MANAGER, SA]) expect((await api(as).del(`/${id}`)).status).toBe(403);
    db.audits = [];
    expect((await api(ALICE).del(`/${id}`)).status).toBe(200);
    expect(db.complaints).toHaveLength(0);
    expect(db.audits[0]).toMatchObject({ action: 'DELETE', entityId: id });
    expect((await api(ALICE).del(`/${id}`)).status).toBe(404);
  });
});

describe('complaint managers', () => {
  it('lets only a Super Admin list, add and remove managers', async () => {
    for (const as of [ALICE, MANAGER, VIEWER]) {
      expect((await api(as).get('/managers')).status).toBe(403);
      expect((await api(as).put(`/managers/${BOB}`)).status).toBe(403);
      expect((await api(as).del(`/managers/${MANAGER}`)).status).toBe(403);
    }
    expect(db.managers).toEqual([MANAGER]);
    expect((await api(SA).get('/managers')).body.data.map((u: any) => u.id)).toEqual([MANAGER]);
  });

  it('adds and removes with audit rows, and refuses repeats and unknown or blocked people', async () => {
    expect((await api(SA).put(`/managers/${BOB}`)).status).toBe(200);
    expect(db.managers).toContain(BOB);
    expect(db.audits[0]).toMatchObject({ entity: 'COMPLAINT', action: 'CREATE', actorId: SA, meta: { complaintManager: true } });
    expect((await api(SA).put(`/managers/${BOB}`)).status).toBe(409);
    expect((await api(SA).put(`/managers/${n(99, 7)}`)).status).toBe(404);
    expect((await api(SA).put(`/managers/${n(7)}`)).status).toBe(400);
    expect((await api(SA).del(`/managers/${BOB}`)).status).toBe(200);
    expect(db.managers).toEqual([MANAGER]);
    expect(db.audits[1]).toMatchObject({ action: 'DELETE', meta: { complaintManager: true } });
    expect((await api(SA).del(`/managers/${BOB}`)).status).toBe(404);
  });

  it('a new manager can read complaints straight away', async () => {
    const id = await raise(ALICE);
    expect((await api(BOB).get(`/${id}`)).status).toBe(404);
    await api(SA).put(`/managers/${BOB}`);
    expect((await api(BOB).get(`/${id}`)).status).toBe(200);
  });
});

describe('supporting documents', () => {
  it('open for the uploader and for a manager only while attached to a complaint', async () => {
    const key = `COMPLAINT_DOC/${ALICE}/${n(1, 8)}-proof.pdf`;
    const loose = `COMPLAINT_DOC/${ALICE}/${n(2, 8)}-other.pdf`;
    await raise(ALICE, { supportingDocs: [key] });
    const actor = (id: string, isComplaintManager = false) =>
      ({ id, systemRole: 'USER', accountStatus: 'ACTIVE', deleted: false, memberships: [], toolPermissions: [], isComplaintManager }) as any;
    expect((await createDownloadUrl(actor(ALICE), key)).url).toContain('X-Amz-Signature');
    expect((await createDownloadUrl(actor(MANAGER, true), key)).url).toContain('X-Amz-Signature');
    await expect(createDownloadUrl(actor(MANAGER, true), loose)).rejects.toMatchObject({ statusCode: 403 });
    await expect(createDownloadUrl(actor(BOB), key)).rejects.toMatchObject({ statusCode: 403 });
  });
});
