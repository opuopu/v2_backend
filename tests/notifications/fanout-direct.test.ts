import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0110: REALTIME_PUBLISH=direct. The request broadcasts once right after commit and queues only the push;
// when Centrifugo fails or is too slow, the whole event goes to the queue as before (ADR 0051).

const { queued, enqueueMock } = vi.hoisted(() => {
  const queued: { name: string; data: any; options: any }[] = [];
  const enqueueMock = vi.fn(async (name: string, data: any, options: any) => {
    queued.push({ name, data, options });
  });
  return { queued, enqueueMock };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueWithData: enqueueMock, enqueueJob: vi.fn() }));

import config from '../../src/config';
import { DIRECT_PUBLISH_TIMEOUT_MS, NOTICE_PUSH_QUEUE, queueFanout, REALTIME_FANOUT_QUEUE } from '../../src/modules/Notification/notification.fanout';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const forty = Array.from({ length: 40 }, (_, i) => uid(i + 1));
const notice = { title: 't', body: 'b', tag: 'x', url: '/my-work' };
const event = { type: 'notification', itemId: 'i1' };
const fetchMock = vi.fn();
let mode: 'direct' | 'queue';

beforeAll(() => {
  mode = config.realtime_publish;
  (config as { realtime_publish: string }).realtime_publish = 'direct';
});
afterAll(() => {
  (config as { realtime_publish: string }).realtime_publish = mode;
});
beforeEach(() => {
  queued.length = 0;
  enqueueMock.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ result: {} }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

describe('direct publish', () => {
  it('broadcasts once to every channel with a time limit and queues only the push', async () => {
    await queueFanout({ userIds: [...forty, uid(1)], event, push: { userIds: forty.slice(0, 3), notice } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/broadcast$/);
    expect(JSON.parse(init.body).channels).toHaveLength(40);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(queued).toHaveLength(1);
    expect(queued[0].name).toBe(NOTICE_PUSH_QUEUE);
    expect(queued[0].data).toEqual({ userIds: forty.slice(0, 3), notice });
    expect(queued[0].options.retryLimit).toBe(0);
  });

  it('queues nothing when there is no push', async () => {
    await queueFanout({ userIds: forty, event });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('a failed broadcast puts the whole event on the queue, so the worker retries it and sends the push', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await queueFanout({ userIds: forty, event, push: { userIds: [uid(1)], notice } });
    expect(queued).toHaveLength(1);
    expect(queued[0].name).toBe(REALTIME_FANOUT_QUEUE);
    expect(queued[0].data).toEqual({ userIds: forty, event, push: { userIds: [uid(1)], notice } });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a Centrifugo that never answers is given up after the time limit, then queued', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const started = Date.now();
    await queueFanout({ userIds: forty, event });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(DIRECT_PUBLISH_TIMEOUT_MS - 50);
    expect(took).toBeLessThan(DIRECT_PUBLISH_TIMEOUT_MS + 1000);
    expect(queued.map((q) => q.name)).toEqual([REALTIME_FANOUT_QUEUE]);
    warn.mockRestore();
  });

  it('a push that cannot be queued is skipped; the request does not fail', async () => {
    enqueueMock.mockRejectedValueOnce(new Error('queue down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(queueFanout({ userIds: forty, event, push: { userIds: [uid(1)], notice } })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
