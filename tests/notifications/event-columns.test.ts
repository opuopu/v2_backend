import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0051 (T-230): notification rows carry eventId, projectId and itemId as columns.

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], notes: [] as Row[], nextId: 1n, updateWheres: [] as Row[] };
  const matches = (n: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => (v === null ? n[k] === null : typeof v === 'object' ? false : n[k] === v));
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => db.users.find((u) => u.id === where.id) ?? null,
      findMany: async () => [],
    },
    notification: {
      createManyAndReturn: async ({ data }: Row) =>
        data.map((d: Row) => {
          const row = { id: db.nextId++, readAt: null, createdAt: new Date(), ...d };
          db.notes.push(row);
          return row;
        }),
      updateMany: async ({ where, data }: Row) => {
        db.updateWheres.push(where);
        const hit = db.notes.filter((n) => matches(n, where));
        hit.forEach((n) => (n.readAt = data.readAt));
        return { count: hit.length };
      },
      findFirst: async ({ where }: Row) => db.notes.find((n) => matches(n, where)) ?? null,
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(fake),
  };
  return { db, fake };
});
vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/authz/orgTree', () => ({ getOrgTree: async () => ({}) }));
vi.mock('../../src/lib/realtime', () => ({ broadcast: vi.fn(), broadcastStrict: vi.fn(), disconnect: vi.fn(), personalChannel: (id: string) => `personal:${id}` }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueWithData: vi.fn(async () => undefined), enqueueJob: vi.fn() }));

import app from '../../src/app';
import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';
import { markItemRead, notify } from '../../src/modules/Notification/notification.service';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';
const P2 = '44444444-4444-4444-8444-444444444444';
const I1 = '55555555-5555-4555-8555-555555555555';
const I2 = '66666666-6666-4666-8666-666666666666';
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 1 }, 'test_access_secret');
const user = (id: string) => ({ id, systemRole: 'USER', accountStatus: 'ACTIVE', deletedAt: null, sessionVersion: 1, memberships: [], toolPermissions: [], complaintManager: null });
const T = NOTIFICATION_TYPE.WORK_ITEM_NEW;
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeEach(() => {
  db.users = [user(A), user(B)];
  db.notes = [];
  db.nextId = 1n;
  db.updateWheres = [];
});

describe('notify writes the event columns', () => {
  it('one event to 40 recipients gives 40 rows with one eventId and the payload ids', async () => {
    const recipients = Array.from({ length: 40 }, (_, i) => uid(i + 1));
    await fake.$transaction((tx: any) => notify(tx, recipients, T, { projectId: P1, itemId: I1, text: 'x' }));
    expect(db.notes).toHaveLength(40);
    const ids = new Set(db.notes.map((n) => n.eventId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(db.notes.every((n) => n.projectId === P1 && n.itemId === I1)).toBe(true);
  });

  it('a payload without uuids leaves the columns null', async () => {
    await fake.$transaction((tx: any) => notify(tx, [A], T, { projectId: null, itemId: 'not-a-uuid' }));
    expect(db.notes[0].projectId).toBeNull();
    expect(db.notes[0].itemId).toBeNull();
  });
});

describe('markItemRead uses the columns', () => {
  const row = (recipientId: string, projectId: string, itemId: string | null) =>
    db.notes.push({ id: db.nextId++, recipientId, projectId, itemId, eventId: null, readAt: null, payload: {}, createdAt: new Date() });

  it('marks only that project, or only that item, and never filters on the payload', async () => {
    row(A, P1, I1);
    row(A, P1, I2);
    row(A, P2, null);
    row(B, P1, I1);
    expect(await markItemRead(A, P1, I1)).toBe(1);
    expect(await markItemRead(A, P1)).toBe(1);
    expect(db.notes.filter((n) => n.readAt).map((n) => [n.recipientId, n.projectId])).toEqual([[A, P1], [A, P1]]);
    expect(db.updateWheres.every((w) => !('payload' in w) && !('AND' in w))).toBe(true);
  });
});

describe('POST /notifications/read-event/:eventId', () => {
  it("marks only the caller's row; another user's event is a 404", async () => {
    await fake.$transaction((tx: any) => notify(tx, [A, B], T, { projectId: P1 }));
    const eventId = db.notes[0].eventId as string;
    const ok = await request(app).post(`/api/v1/notifications/read-event/${eventId}`).set('Authorization', token(A));
    expect(ok.status).toBe(200);
    expect(db.notes.find((n) => n.recipientId === A)?.readAt).not.toBeNull();
    expect(db.notes.find((n) => n.recipientId === B)?.readAt).toBeNull();

    // An event that only B received.
    await fake.$transaction((tx: any) => notify(tx, [B], T, { projectId: P1 }));
    const other = db.notes[db.notes.length - 1].eventId as string;
    const res = await request(app).post(`/api/v1/notifications/read-event/${other}`).set('Authorization', token(A));
    expect(res.status).toBe(404);
    expect(db.notes[db.notes.length - 1].readAt).toBeNull();
  });

  it('a malformed id is a 404', async () => {
    const res = await request(app).post('/api/v1/notifications/read-event/123').set('Authorization', token(A));
    expect(res.status).toBe(404);
  });
});
