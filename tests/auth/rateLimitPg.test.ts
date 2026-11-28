import crypto from 'crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createTestPrisma } from '../helpers/db';
import { deleteExpiredRateLimitCounters, PgRateLimitStore } from '../../src/lib/pgRateLimitStore';
import { createRateLimiter, FallbackRateLimitStore, MemoryRateLimitStore } from '../../src/lib/rateLimiter';

// Runs against the dev database from .env. Keys are random and removed afterwards.
const db = createTestPrisma();
const run = crypto.randomUUID();
const used: string[] = [];
const key = (name: string) => {
  const k = `test:fix-limiter:${run}:${name}`;
  used.push(k);
  return k;
};
const WINDOW = 15 * 60 * 1000;

afterAll(async () => {
  const store = new PgRateLimitStore(db);
  for (const k of used) await store.reset(k);
  await db.$disconnect();
});

describe('PgRateLimitStore', () => {
  it('shares counters between two limiter instances (two processes)', async () => {
    const k = key('shared');
    const a = createRateLimiter(new PgRateLimitStore(db), { max: 5, windowMs: WINDOW });
    const b = createRateLimiter(new PgRateLimitStore(db), { max: 5, windowMs: WINDOW });
    for (let i = 0; i < 5; i += 1) {
      const limiter = i % 2 === 0 ? a : b;
      expect((await limiter.consume(k)).allowed).toBe(true);
    }
    const sixth = await b.consume(k);
    expect(sixth.allowed).toBe(false);
    expect(sixth.retryAfterSeconds).toBeGreaterThan(0);
    expect(sixth.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
  });

  it('counts concurrent attempts exactly once each (atomic upsert)', async () => {
    const k = key('concurrent');
    const store = new PgRateLimitStore(db);
    const hits = await Promise.all(Array.from({ length: 10 }, () => store.increment(k, WINDOW)));
    expect(hits.map((h) => h.count).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('restarts the window once it has ended, in the same statement', async () => {
    const k = key('expiry');
    let now = Date.now();
    const clock = () => now;
    const limiter = createRateLimiter(new PgRateLimitStore(db, clock), { max: 5, windowMs: WINDOW }, clock);
    for (let i = 0; i < 5; i += 1) expect((await limiter.consume(k)).allowed).toBe(true);
    expect((await limiter.consume(k)).allowed).toBe(false);
    now += WINDOW;
    expect((await limiter.consume(k)).allowed).toBe(true);
  });

  it('refund and reset change the shared counter', async () => {
    const k = key('refund');
    const store = new PgRateLimitStore(db);
    await store.increment(k, WINDOW);
    await store.increment(k, WINDOW);
    await store.decrement(k);
    expect((await store.increment(k, WINDOW)).count).toBe(2);
    await store.reset(k);
    expect((await store.increment(k, WINDOW)).count).toBe(1);
  });

  it('stores only a hash of the key and the cleanup removes ended windows', async () => {
    const k = key('cleanup');
    const past = Date.now() - 2 * WINDOW;
    await new PgRateLimitStore(db, () => past).increment(k, WINDOW);
    const hash = crypto.createHash('sha256').update(k).digest('hex');
    const before = await db.rateLimitCounter.findUnique({ where: { key: hash } });
    expect(before?.count).toBe(1);
    expect(await db.rateLimitCounter.findUnique({ where: { key: k } })).toBeNull();

    await deleteExpiredRateLimitCounters(db);
    expect(await db.rateLimitCounter.findUnique({ where: { key: hash } })).toBeNull();
  });
});

describe('FallbackRateLimitStore', () => {
  it('falls back to in-process counters and warns without the key when the database fails', async () => {
    const broken = new PgRateLimitStore({
      $queryRaw: () => Promise.reject(new Error('connection refused')),
      $executeRaw: () => Promise.reject(new Error('connection refused')),
    } as unknown as ConstructorParameters<typeof PgRateLimitStore>[0]);
    const warn = vi.fn();
    const store = new FallbackRateLimitStore(broken, new MemoryRateLimitStore(), warn);
    const limiter = createRateLimiter(store, { max: 2, windowMs: WINDOW });

    expect((await limiter.consume('login:pair:e100:10.1.2.3')).allowed).toBe(true);
    expect((await limiter.consume('login:pair:e100:10.1.2.3')).allowed).toBe(true);
    expect((await limiter.consume('login:pair:e100:10.1.2.3')).allowed).toBe(false);
    await expect(limiter.reset('login:pair:e100:10.1.2.3')).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toMatch(/e100|10\.1\.2\.3/);
  });
});
