import crypto from 'crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

// ADR 0054: the chat, @all and webhook limits are shared by every API process (rate_limit_counters).
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { prisma } from '../../src/lib/prisma';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../src/lib/sharedRateLimit';

const run = crypto.randomUUID();
const WINDOW = 60_000;
const cleanup: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const c of cleanup) await c();
  await prisma.$disconnect();
});

describe('shared rate limits', () => {
  it('two processes (two stores) count against one limit', async () => {
    const opts = { max: 3, windowMs: WINDOW };
    const a = createSharedRateLimiter(newSharedRateLimitStore(), 'test-shared', opts);
    const b = createSharedRateLimiter(newSharedRateLimitStore(), 'test-shared', opts);
    cleanup.push(() => a.reset(run));
    const results = [await a.consume(run), await b.consume(run), await a.consume(run), await b.consume(run)];
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
  });

  it('limiters with different names never share a counter for the same key', async () => {
    const store = newSharedRateLimitStore();
    const send = createSharedRateLimiter(store, 'test-send', { max: 1, windowMs: WINDOW });
    const typing = createSharedRateLimiter(store, 'test-typing', { max: 1, windowMs: WINDOW });
    cleanup.push(() => send.reset(run), () => typing.reset(run));
    expect((await send.consume(run)).allowed).toBe(true);
    expect((await typing.consume(run)).allowed).toBe(true);
    expect((await send.consume(run)).allowed).toBe(false);
  });
});
