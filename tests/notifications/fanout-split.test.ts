import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0051 (T-237): pushes have their own queue (live delivery never waits for push services), and the VAPID
// header is signed once per push service instead of once per push.

const { pushMock, webpushMock } = vi.hoisted(() => ({
  pushMock: vi.fn(async () => undefined),
  webpushMock: { getVapidHeaders: vi.fn((aud: string, _s: string, _p: string, _k: string, _e: string, exp: number) => ({ Authorization: `vapid ${aud} ${exp}` })), sendNotification: vi.fn() },
}));
vi.mock('../../src/modules/Push/push.deliver', () => ({ pushNotice: pushMock }));
vi.mock('web-push', () => ({ default: webpushMock }));

import config from '../../src/config';
import { VAPID_REFRESH_S, VAPID_TTL_S, vapidAuthorization } from '../../src/lib/webPush';
import { broadcastFanout, NOTICE_PUSH_QUEUE, REALTIME_FANOUT_QUEUE } from '../../src/modules/Notification/notification.fanout';
import { startRealtimeFanoutWorker } from '../../src/modules/Notification/notification.job';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const forty = Array.from({ length: 40 }, (_, i) => uid(i + 1));
const notice = { title: 't', body: 'b', tag: 'x', url: '/my-work' };
const fetchMock = vi.fn();

type Handler = (jobs: { id: string; data: any }[]) => Promise<void>;
const fakeBoss = () => {
  const handlers: Record<string, Handler> = {};
  const boss = {
    createQueue: vi.fn(async () => undefined),
    work: vi.fn(async (name: string, _opts: unknown, fn: Handler) => {
      handlers[name] = fn;
      return 'w';
    }),
    insert: vi.fn(async () => ['id']),
    fail: vi.fn(async () => undefined),
  };
  return { boss, handlers };
};

beforeEach(() => {
  pushMock.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ result: {} }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('broadcast step', () => {
  it('one post = one Centrifugo broadcast call and no push or presence call; the push comes back to be queued', async () => {
    const push = await broadcastFanout({ userIds: forty, event: { type: 'notification' }, push: { userIds: forty.slice(0, 28), notice } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/broadcast$/);
    expect(pushMock).not.toHaveBeenCalled();
    expect(push).toEqual({ userIds: forty.slice(0, 28), notice });
  });

  it('an event without a push returns nothing to queue', async () => {
    expect(await broadcastFanout({ userIds: forty, event: { type: 'notification' } })).toBeNull();
  });
});

describe('worker', () => {
  it('queues the pushes of a batch in one insert, fails only the job whose broadcast failed, and never pushes inline', async () => {
    const { boss, handlers } = fakeBoss();
    await startRealtimeFanoutWorker(boss as never);
    expect(Object.keys(handlers).sort()).toEqual([NOTICE_PUSH_QUEUE, REALTIME_FANOUT_QUEUE].sort());

    let call = 0;
    fetchMock.mockImplementation(async () => (++call === 2 ? new Response('down', { status: 503 }) : new Response(JSON.stringify({ result: {} }), { status: 200 })));
    await handlers[REALTIME_FANOUT_QUEUE]([
      { id: 'a', data: { userIds: forty, event: { n: 1 }, push: { userIds: [uid(1)], notice } } },
      { id: 'b', data: { userIds: forty, event: { n: 2 }, push: { userIds: [uid(2)], notice } } },
      { id: 'c', data: { userIds: forty, event: { n: 3 } } },
    ]);
    expect(boss.insert).toHaveBeenCalledTimes(1);
    const [queue, rows] = boss.insert.mock.calls[0] as unknown as [string, { data: unknown; retryLimit: number }[]];
    expect(queue).toBe(NOTICE_PUSH_QUEUE);
    expect(rows).toEqual([{ data: { userIds: [uid(1)], notice }, retryLimit: 0 }]);
    expect(boss.fail).toHaveBeenCalledTimes(1);
    expect((boss.fail.mock.calls[0] as unknown[])[1]).toBe('b');
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('the push worker sends each queued event', async () => {
    const { boss, handlers } = fakeBoss();
    await startRealtimeFanoutWorker(boss as never);
    await handlers[NOTICE_PUSH_QUEUE]([
      { id: 'p1', data: { userIds: [uid(1)], notice } },
      { id: 'p2', data: { userIds: [uid(2), uid(3)], notice } },
    ]);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(pushMock).toHaveBeenCalledWith([uid(2), uid(3)], notice);
  });

  it('pushes are sent inline when the push queue cannot be written, so none are lost', async () => {
    const { boss, handlers } = fakeBoss();
    boss.insert.mockRejectedValueOnce(new Error('db down'));
    await startRealtimeFanoutWorker(boss as never);
    await handlers[REALTIME_FANOUT_QUEUE]([{ id: 'a', data: { userIds: forty, event: {}, push: { userIds: [uid(1)], notice } } }]);
    expect(pushMock).toHaveBeenCalledWith([uid(1)], notice);
  });
});

describe('VAPID header cache', () => {
  const saved = config.vapid;
  beforeEach(() => {
    (config as { vapid: unknown }).vapid = { subject: 'mailto:ops@portal.test', publicKey: 'pub', privateKey: 'priv' };
    webpushMock.getVapidHeaders.mockClear();
  });
  afterEach(() => {
    (config as { vapid: unknown }).vapid = saved;
  });

  it('signs once per push service and reuses the header until an hour before it expires', () => {
    const t0 = 2_000_000_000;
    const a = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', t0);
    expect(vapidAuthorization('https://fcm.googleapis.com/fcm/send/def', t0 + 60)).toBe(a);
    expect(webpushMock.getVapidHeaders).toHaveBeenCalledTimes(1);
    expect(webpushMock.getVapidHeaders.mock.calls[0][0]).toBe('https://fcm.googleapis.com');
    expect(webpushMock.getVapidHeaders.mock.calls[0][5]).toBe(t0 + VAPID_TTL_S);

    vapidAuthorization('https://updates.push.services.mozilla.com/wpush/v2/x', t0);
    expect(webpushMock.getVapidHeaders).toHaveBeenCalledTimes(2);

    const late = t0 + VAPID_TTL_S - VAPID_REFRESH_S;
    expect(vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', late)).not.toBe(a);
    expect(webpushMock.getVapidHeaders).toHaveBeenCalledTimes(3);
  });

  it('push off: no header', () => {
    (config as { vapid: unknown }).vapid = null;
    expect(vapidAuthorization('https://fcm.googleapis.com/x')).toBeNull();
  });
});
