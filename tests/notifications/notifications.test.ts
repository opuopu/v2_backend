import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, broadcastMock } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], notes: [] as Row[], nextId: 1n };
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => db.users.find((u) => u.id === where.id) ?? null,
      findMany: async () => db.users.filter((u) => u.systemRole === 'SUPER_ADMIN'),
    },
    notification: {
      createManyAndReturn: async ({ data }: Row) =>
        data.map((d: Row) => {
          const row = { id: db.nextId++, readAt: null, createdAt: new Date(), ...d };
          db.notes.push(row);
          return row;
        }),
      findMany: async ({ where, take }: Row) =>
        db.notes
          .filter((n) => n.recipientId === where.recipientId && (!where.id || n.id < where.id.lt))
          .sort((a, b) => (a.id < b.id ? 1 : -1))
          .slice(0, take),
      count: async ({ where }: Row) =>
        db.notes.filter((n) => n.recipientId === where.recipientId && n.readAt === null).length,
      updateMany: async ({ where, data }: Row) => {
        const hit = db.notes.filter(
          (n) =>
            n.recipientId === where.recipientId &&
            (where.id === undefined || n.id === where.id) &&
            (where.readAt === undefined || n.readAt === where.readAt),
        );
        hit.forEach((n) => (n.readAt = data.readAt));
        return { count: hit.length };
      },
      findFirst: async ({ where }: Row) =>
        db.notes.find((n) => n.id === where.id && n.recipientId === where.recipientId) ?? null,
    },
    // A transaction that discards its rows when the callback throws.
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => {
      const before = db.notes.length;
      try {
        return await fn(fake);
      } catch (err) {
        db.notes.length = before;
        throw err;
      }
    },
  };
  return { db, fake, broadcastMock: vi.fn(async () => undefined) };
});
vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/authz/orgTree', () => ({ getOrgTree: async () => ({}) }));
vi.mock('../../src/lib/realtime', () => ({ broadcast: broadcastMock, disconnect: vi.fn(), personalChannel: (id: string) => `personal:${id}` }));

import app from '../../src/app';
import { notifyAlertHook } from '../../src/jobs/notifyAlertHook';
import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';
import { notify } from '../../src/modules/Notification/notification.service';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 1 }, 'test_access_secret');
const user = (id: string, systemRole = 'USER') => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 1,
  memberships: [],
  toolPermissions: [],
  complaintManager: null,
});
const T = NOTIFICATION_TYPE.JOB_FAILED;

beforeEach(() => {
  db.users = [user(A), user(B, 'SUPER_ADMIN')];
  db.notes = [];
  db.nextId = 1n;
  broadcastMock.mockClear();
});

describe('notify', () => {
  it('a rolled-back transaction leaves no row and sends no event', async () => {
    await expect(
      fake.$transaction(async (tx: any) => {
        const { publish } = await notify(tx, [A], T, { n: 1 });
        // The caller throws before commit, so publish is never reached.
        throw new Error('rollback');
        await publish();
      }),
    ).rejects.toThrow('rollback');
    expect(db.notes).toHaveLength(0);
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  it('saves in the transaction and publishes only when asked', async () => {
    const { publish } = await fake.$transaction((tx: any) => notify(tx, [A, A, B], T, { n: 1 }));
    expect(db.notes).toHaveLength(2);
    expect(broadcastMock).not.toHaveBeenCalled();
    await publish();
    expect(broadcastMock).toHaveBeenCalledTimes(2);
    expect(broadcastMock.mock.calls.map((c: any) => c[0][0]).sort()).toEqual([A, B]);
  });
});

describe('notification routes', () => {
  const seed = async () => {
    await fake.$transaction((tx: any) => notify(tx, [A], T, { n: 1 }));
    await fake.$transaction((tx: any) => notify(tx, [A], T, { n: 2 }));
    await fake.$transaction((tx: any) => notify(tx, [B], T, { n: 3 }));
  };
  const get = (id: string, q = '') =>
    request(app).get(`/api/v1/notifications${q}`).set('Authorization', `Bearer ${token(id)}`);

  it('lists only my rows, newest first, with cursor paging and unread count', async () => {
    await seed();
    const first = await get(A, '?limit=1');
    expect(first.status).toBe(200);
    expect(first.body.data.map((r: any) => r.id)).toEqual(['2']);
    expect(first.body.meta.nextCursor).toBe('2');
    expect(first.body.meta.unreadCount).toBe(2);
    const second = await get(A, '?limit=1&cursor=2');
    expect(second.body.data.map((r: any) => r.id)).toEqual(['1']);
    expect(second.body.meta.nextCursor).toBeNull();
  });

  it('another user cannot read or mark my notification', async () => {
    await seed();
    const res = await request(app).post('/api/v1/notifications/1/read').set('Authorization', `Bearer ${token(B)}`);
    expect(res.status).toBe(404);
    expect(db.notes.find((n) => n.id === 1n)?.readAt).toBeNull();
  });

  it('marks one read, then all read, and the unread count follows', async () => {
    await seed();
    const one = await request(app).post('/api/v1/notifications/1/read').set('Authorization', `Bearer ${token(A)}`);
    expect(one.status).toBe(200);
    expect((await get(A)).body.meta.unreadCount).toBe(1);
    const all = await request(app).post('/api/v1/notifications/read-all').set('Authorization', `Bearer ${token(A)}`);
    expect(all.body.data.count).toBe(1);
    expect((await get(A)).body.meta.unreadCount).toBe(0);
    expect((await get(B)).body.meta.unreadCount).toBe(1);
  });

  it('refuses a request with no session', async () => {
    expect((await request(app).get('/api/v1/notifications')).status).toBe(401);
  });
});

describe('job failure alert', () => {
  it('notifies the Super Admins and pushes the event', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await notifyAlertHook.jobFailedRepeatedly('cleanup', 3, new Error('x'));
    expect(db.notes).toHaveLength(1);
    expect(db.notes[0].recipientId).toBe(B);
    expect(db.notes[0].payload).toEqual({ jobName: 'cleanup', failures: 3 });
    expect(broadcastMock).toHaveBeenCalledTimes(1);
  });
});
