import { PgRateLimitStore } from './pgRateLimitStore';
import { prisma } from './prisma';
import { createRateLimiter, FallbackRateLimitStore, MemoryRateLimitStore, type RateLimiter, type RateLimitStore } from './rateLimiter';

// ADR 0054: with several API processes, in-process counters would multiply every limit by the process count.
// Limits use the shared rate_limit_counters table (ADR 0015), falling back to in-process counters if it fails.

/** A shared store with an in-process fallback. Its clear() empties the fallback only (tests). */
export const newSharedRateLimitStore = (): FallbackRateLimitStore => new FallbackRateLimitStore(new PgRateLimitStore(prisma), new MemoryRateLimitStore());

/** Gives each limiter its own key space inside one store, so two limiters keyed by the same user id never share a counter. */
const prefixed = (store: RateLimitStore, name: string): RateLimitStore => ({
  increment: (key, windowMs) => store.increment(`${name}:${key}`, windowMs),
  decrement: (key) => store.decrement(`${name}:${key}`),
  reset: (key) => store.reset(`${name}:${key}`),
});

export const createSharedRateLimiter = (store: RateLimitStore, name: string, options: { max: number; windowMs: number }): RateLimiter =>
  createRateLimiter(prefixed(store, name), options);
