import { describe, expect, it } from 'vitest';
import { counterRates, parsePrometheus, percentile, summariseDelivery, summarisePush, type SentPost } from '../../scripts/loadtest/metrics';

// ADR 0051 (T-228): the load-test summaries on a fixed sample.

const post = (itemId: string | null, sentAt: number, ms: number, status: number, live: string[], push: string[] = []): SentPost => ({
  itemId,
  sentAt,
  respondedAt: sentAt + ms,
  status,
  expectedLive: live,
  expectedPush: push,
});

describe('percentile', () => {
  it('uses nearest rank and handles empty lists', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 50)).toBe(50);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBeNull();
  });
});

describe('summariseDelivery', () => {
  const sent = [post('a', 1000, 40, 201, ['u1', 'u2']), post('b', 2000, 60, 201, ['u1', 'u2']), post(null, 3000, 5, 500, ['u1'])];
  const live = [
    { userId: 'u1', itemId: 'a', at: 1100 },
    { userId: 'u2', itemId: 'a', at: 1300 },
    { userId: 'u1', itemId: 'a', at: 1400 }, // duplicate
    { userId: 'u1', itemId: 'b', at: 2200 },
    { userId: 'u3', itemId: 'b', at: 2200 }, // not expected
    { userId: 'u1', itemId: 'zzz', at: 2300 }, // unknown item
  ];
  const s = summariseDelivery(sent, live);

  it('counts lost, duplicate and unexpected events', () => {
    expect(s.posts).toBe(3);
    expect(s.ok).toBe(2);
    expect(s.errors).toEqual({ '500': 1 });
    expect(s.expectedLive).toBe(4);
    expect(s.deliveredLive).toBe(3);
    expect(s.lostLive).toBe(1); // u2 never got b
    expect(s.duplicateLive).toBe(1);
    expect(s.unexpectedLive).toBe(2);
  });

  it('measures latency from send to first arrival, and API time only for successful posts', () => {
    expect(s.liveP95).toBe(300);
    expect(s.liveP50).toBe(200);
    expect(s.apiP95).toBe(60);
  });
});

describe('summarisePush', () => {
  it('matches arrivals per user in order and counts statuses', () => {
    const sent = [post('a', 1000, 10, 201, [], ['u1', 'u2']), post('b', 2000, 10, 201, [], ['u1']), post(null, 2500, 1, 500, [], ['u1'])];
    const p = summarisePush(sent, [
      { userId: 'u1', at: 1500, status: 201 },
      { userId: 'u1', at: 2600, status: 201 },
      { userId: 'u2', at: 1200, status: 410 },
    ]);
    expect(p.expected).toBe(3);
    expect(p.arrived).toBe(3);
    expect(p.byStatus).toEqual({ '201': 2, '410': 1 });
    expect(p.lagP95).toBe(600);
  });
});

describe('Prometheus parsing', () => {
  it('sums counters per label and turns them into rates', () => {
    const name = 'centrifugo_api_command_duration_seconds_count';
    const before = parsePrometheus(`${name}{method="broadcast",protocol="http"} 10\n`, [name]);
    const after = parsePrometheus(
      ['# HELP x', `${name}{method="broadcast",protocol="http"} 110`, `${name}{method="presence_stats",protocol="http"} 50`, 'other_metric 5'].join('\n'),
      [name],
    );
    expect(counterRates(before, after, 10, 'method')).toEqual({ broadcast: 10, presence_stats: 5 });
  });
});
