import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0051 (T-232): batched presence, 10 pushes at a time, retries on 5xx/429, 404/410 cleanup, 5 s cut-off.

const { sendMock, prismaMock, webpushMock } = vi.hoisted(() => ({
  sendMock: vi.fn(),
  prismaMock: { pushSubscription: { updateMany: vi.fn(async () => ({ count: 0 })), deleteMany: vi.fn(async ({ where }: any) => ({ count: where.id.in.length })) } },
  webpushMock: { sendNotification: vi.fn(), getVapidHeaders: vi.fn(() => ({ Authorization: 'vapid t=x, k=y' })) },
}));
vi.mock('../../src/lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('web-push', () => ({ default: webpushMock }));

import config from '../../src/config';
import { onlineUsers } from '../../src/lib/realtime';
import * as webPushLib from '../../src/lib/webPush';
import { deliverPushes, PUSH_CONCURRENCY, PUSH_TIMEOUT_MS, type PushDelivery } from '../../src/modules/Push/push.deliver';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number): PushDelivery => ({ sub: { id: `s${n}`, endpoint: `https://push.test/${n}`, p256dh: 'k', auth: 'a' }, payload: { title: 't' }, urgency: 'high' });
const fetchMock = vi.fn();

beforeEach(() => {
  sendMock.mockReset();
  prismaMock.pushSubscription.updateMany.mockClear();
  prismaMock.pushSubscription.deleteMany.mockClear();
  vi.spyOn(webPushLib, 'sendPush').mockImplementation(sendMock);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('presence', () => {
  it('40 recipients make one presence call', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => uid(i + 1));
    fetchMock.mockImplementation(async (_url: string, init: any) => {
      const { commands } = JSON.parse(init.body);
      return new Response(JSON.stringify({ replies: commands.map((_: unknown, i: number) => ({ presence_stats: { num_clients: i % 4 === 0 ? 1 : 0, num_users: 0 } })) }), { status: 200 });
    });
    const online = await onlineUsers(ids);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/batch$/);
    const body = JSON.parse(init.body);
    expect(body.parallel).toBe(true);
    expect(body.commands).toHaveLength(40);
    expect(body.commands[0]).toEqual({ presence_stats: { channel: `personal:${ids[0]}` } });
    expect(online).toEqual(ids.filter((_, i) => i % 4 === 0));
  });

  it('a failed lookup reports nobody online', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
    expect(await onlineUsers([uid(1), uid(2)])).toEqual([]);
  });
});

describe('push sender', () => {
  it('never has more than 10 pushes in flight', async () => {
    let now = 0;
    let peak = 0;
    sendMock.mockImplementation(async () => {
      now += 1;
      peak = Math.max(peak, now);
      await new Promise((r) => setTimeout(r, 5));
      now -= 1;
      return 'sent';
    });
    const result = await deliverPushes(Array.from({ length: 40 }, (_, i) => item(i)), new Date(), { backoffMs: [0, 0] });
    expect(result.sent).toBe(40);
    expect(peak).toBe(PUSH_CONCURRENCY);
    expect(peak).toBeLessThanOrEqual(10);
    // lastUsedAt in one statement for the whole batch.
    expect(prismaMock.pushSubscription.updateMany).toHaveBeenCalledTimes(1);
    expect((prismaMock.pushSubscription.updateMany.mock.calls[0] as any)[0].where.id.in).toHaveLength(40);
  });

  it('500 then 201 retries and succeeds; three 500s give up', async () => {
    sendMock.mockResolvedValueOnce('retry').mockResolvedValueOnce('sent');
    expect(await deliverPushes([item(1)], new Date(), { backoffMs: [0, 0] })).toMatchObject({ sent: 1, failed: 0 });
    expect(sendMock).toHaveBeenCalledTimes(2);

    sendMock.mockReset();
    sendMock.mockResolvedValue('retry');
    expect(await deliverPushes([item(2)], new Date(), { backoffMs: [0, 0] })).toMatchObject({ sent: 0, failed: 1 });
    expect(sendMock).toHaveBeenCalledTimes(3);
  });

  it('410 deletes the subscription; a failure does not stop the others', async () => {
    sendMock.mockImplementation(async (sub: { id: string }) => (sub.id === 's1' ? 'gone' : sub.id === 's2' ? 'failed' : 'sent'));
    const result = await deliverPushes([item(1), item(2), item(3)], new Date(), { backoffMs: [0, 0] });
    expect(result).toEqual({ sent: 1, removed: 1, failed: 1 });
    expect((prismaMock.pushSubscription.deleteMany.mock.calls[0] as any)[0].where.id.in).toEqual(['s1']);
  });

  it('a hanging endpoint is cut at 5 s', async () => {
    vi.useFakeTimers();
    sendMock.mockImplementation(() => new Promise(() => undefined));
    const done = deliverPushes([item(1)], new Date(), { backoffMs: [0, 0] });
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS - 1);
    let settled = false;
    void done.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toMatchObject({ sent: 0, failed: 1 });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(PUSH_TIMEOUT_MS).toBe(5000);
  });
});

describe('sendPush answers', () => {
  it('maps 5xx and 429 to retry, 404/410 to gone, and passes a 5 s timeout', async () => {
    (vi.mocked(webPushLib.sendPush) as any).mockRestore?.();
    const original = config.vapid;
    (config as any).vapid = { subject: 'mailto:x@y.z', publicKey: 'p', privateKey: 'q' };
    try {
      const { sendPush } = await vi.importActual<typeof import('../../src/lib/webPush')>('../../src/lib/webPush');
      const fail = (statusCode: number) => webpushMock.sendNotification.mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode }));
      fail(500);
      expect(await sendPush(item(1).sub, {})).toBe('retry');
      fail(429);
      expect(await sendPush(item(1).sub, {})).toBe('retry');
      fail(410);
      expect(await sendPush(item(1).sub, {})).toBe('gone');
      fail(400);
      expect(await sendPush(item(1).sub, {})).toBe('failed');
      webpushMock.sendNotification.mockResolvedValueOnce({});
      expect(await sendPush(item(1).sub, {})).toBe('sent');
      expect(webpushMock.sendNotification.mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 5000, headers: { Authorization: 'vapid t=x, k=y' } });
      // T-237: the cached header replaces per-push signing, and TLS connections are reused.
      expect(webpushMock.sendNotification.mock.calls.at(-1)?.[2].vapidDetails).toBeUndefined();
      expect(webpushMock.sendNotification.mock.calls.at(-1)?.[2].agent?.keepAlive).toBe(true);
    } finally {
      (config as any).vapid = original;
    }
  });
});
