import { beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0051 (T-231): one fan-out job per event, one Centrifugo broadcast per job, no network call in the request.

const { db, fake, queued, enqueueMock, pushMock } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { notes: [] as Row[], nextId: 1n };
  const fake: Row = {
    user: { findMany: async () => [] },
    notification: {
      createManyAndReturn: async ({ data }: Row) =>
        data.map((d: Row) => {
          const row = { id: db.nextId++, createdAt: new Date(), ...d };
          db.notes.push(row);
          return row;
        }),
    },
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
  const queued: { name: string; data: any }[] = [];
  const enqueueMock = vi.fn(async (name: string, data: any) => {
    queued.push({ name, data });
  });
  const pushMock = vi.fn(async () => undefined);
  return { db, fake, queued, enqueueMock, pushMock };
});
vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueWithData: enqueueMock, enqueueJob: vi.fn() }));
vi.mock('../../src/modules/Push/push.deliver', () => ({ pushNotice: pushMock }));

import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';
import { REALTIME_FANOUT_QUEUE, runFanout } from '../../src/modules/Notification/notification.fanout';
import { notify } from '../../src/modules/Notification/notification.service';

const P = '33333333-3333-4333-8333-333333333333';
const I = '55555555-5555-4555-8555-555555555555';
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const forty = Array.from({ length: 40 }, (_, i) => uid(i + 1));
const notice = { title: 't', body: 'b', tag: 'x', url: '/my-work' };
const fetchMock = vi.fn();

beforeEach(() => {
  db.notes = [];
  queued.length = 0;
  enqueueMock.mockClear();
  pushMock.mockReset();
  pushMock.mockImplementation(async () => undefined);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ result: {} }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

describe('one job and one broadcast per event', () => {
  it('a post to 40 recipients queues exactly one job; the worker makes one broadcast call with 40 channels', async () => {
    const { publish } = await fake.$transaction((tx: any) =>
      notify(tx, forty, NOTIFICATION_TYPE.WORK_ITEM_NEW, { projectId: P, itemId: I, byId: uid(99), text: 'New client message' }, { push: { userIds: forty.slice(0, 30), notice } }),
    );
    await publish();
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(queued[0].name).toBe(REALTIME_FANOUT_QUEUE);
    expect(queued[0].data.userIds).toHaveLength(40);
    expect(fetchMock).not.toHaveBeenCalled();

    const event = queued[0].data.event;
    expect(event).toMatchObject({ type: 'notification', notificationType: NOTIFICATION_TYPE.WORK_ITEM_NEW, projectId: P, itemId: I, actorId: uid(99) });
    expect(event.eventId).toBe(db.notes[0].eventId);
    expect(event).not.toHaveProperty('muted');

    await runFanout(queued[0].data);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/broadcast$/);
    const body = JSON.parse(init.body);
    expect(body.channels).toHaveLength(40);
    expect(body.channels[0]).toBe(`personal:${uid(1)}`);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect((pushMock.mock.calls[0] as unknown[])[0]).toHaveLength(30);
  });

  it('publish returns at once while Centrifugo and push hang', async () => {
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    pushMock.mockImplementation(() => new Promise(() => undefined));
    const { publish } = await fake.$transaction((tx: any) => notify(tx, forty, NOTIFICATION_TYPE.WORK_ITEM_NEW, { projectId: P }, { push: { userIds: forty, notice } }));
    const started = Date.now();
    await publish();
    expect(Date.now() - started).toBeLessThan(100);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('a rolled-back transaction queues nothing', async () => {
    await expect(
      fake.$transaction(async (tx: any) => {
        const { publish } = await notify(tx, forty, NOTIFICATION_TYPE.WORK_ITEM_NEW, { projectId: P });
        throw new Error('rollback');
        await publish();
      }),
    ).rejects.toThrow('rollback');
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('when the job cannot be queued, the event is broadcast once directly and no push is sent', async () => {
    enqueueMock.mockRejectedValueOnce(new Error('queue down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { publish } = await fake.$transaction((tx: any) => notify(tx, forty, NOTIFICATION_TYPE.WORK_ITEM_NEW, { projectId: P }, { push: { userIds: forty, notice } }));
    await publish();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).channels).toHaveLength(40);
    expect(pushMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a failed broadcast throws (pg-boss retries) and sends no push', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
    await expect(runFanout({ userIds: forty, event: { type: 'notification' }, push: { userIds: forty, notice } })).rejects.toThrow(/503/);
    expect(pushMock).not.toHaveBeenCalled();
  });
});
