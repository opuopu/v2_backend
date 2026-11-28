// Fixed-window rate limiting behind a store interface (ADR 0011). The in-memory store
// keeps counters in this process only; PgRateLimitStore (pgRateLimitStore.ts, ADR 0015) shares
// them between processes without touching callers.

export type RateLimitHit = { count: number; resetAt: number };

export interface RateLimitStore {
  /** Adds one to the key's counter, starting a new window if the old one has ended. */
  increment(key: string, windowMs: number): Promise<RateLimitHit>;
  /** Takes one back, for example after a successful login. */
  decrement(key: string): Promise<void>;
  reset(key: string): Promise<void>;
}

export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number };

export interface RateLimiter {
  consume(key: string): Promise<RateLimitResult>;
  refund(key: string): Promise<void>;
  reset(key: string): Promise<void>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly counters = new Map<string, RateLimitHit>();
  private calls = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async increment(key: string, windowMs: number): Promise<RateLimitHit> {
    const now = this.now();
    this.pruneSometimes(now);
    const current = this.counters.get(key);
    const hit =
      current && current.resetAt > now
        ? { count: current.count + 1, resetAt: current.resetAt }
        : { count: 1, resetAt: now + windowMs };
    this.counters.set(key, hit);
    return hit;
  }

  async decrement(key: string): Promise<void> {
    const current = this.counters.get(key);
    if (!current) return;
    if (current.count <= 1) this.counters.delete(key);
    else this.counters.set(key, { ...current, count: current.count - 1 });
  }

  async reset(key: string): Promise<void> {
    this.counters.delete(key);
  }

  clear(): void {
    this.counters.clear();
  }

  // Drops ended windows every 1000 calls so the map cannot grow without bound.
  private pruneSometimes(now: number): void {
    this.calls += 1;
    if (this.calls % 1000 !== 0) return;
    for (const [key, hit] of this.counters) {
      if (hit.resetAt <= now) this.counters.delete(key);
    }
  }
}

/**
 * Uses the shared store, and falls back to a per-process store when the shared one fails, so a
 * database fault never lets a request through uncounted (ADR 0015). The warning is logged at most
 * once a minute and never includes the key, which can hold an employee ID and an IP.
 */
export class FallbackRateLimitStore implements RateLimitStore {
  private lastWarnAt = -Infinity;

  constructor(
    private readonly primary: RateLimitStore,
    readonly fallback: MemoryRateLimitStore,
    private readonly warn: (message: string) => void = (message) => {
      // eslint-disable-next-line no-console
      console.warn(message);
    },
    private readonly now: () => number = Date.now,
  ) {}

  increment(key: string, windowMs: number): Promise<RateLimitHit> {
    return this.attempt(() => this.primary.increment(key, windowMs), () => this.fallback.increment(key, windowMs));
  }

  decrement(key: string): Promise<void> {
    return this.attempt(() => this.primary.decrement(key), () => this.fallback.decrement(key));
  }

  reset(key: string): Promise<void> {
    return this.attempt(() => this.primary.reset(key), () => this.fallback.reset(key));
  }

  /** Clears the in-process fallback counters (used by tests). */
  clear(): void {
    this.fallback.clear();
  }

  private async attempt<T>(run: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch {
      const now = this.now();
      if (now - this.lastWarnAt >= 60_000) {
        this.lastWarnAt = now;
        this.warn('[rate-limit] shared counter store failed; using in-process counters');
      }
      return fallback();
    }
  }
}

export const createRateLimiter = (
  store: RateLimitStore,
  options: { max: number; windowMs: number },
  now: () => number = Date.now,
): RateLimiter => ({
  async consume(key) {
    const hit = await store.increment(key, options.windowMs);
    return {
      allowed: hit.count <= options.max,
      retryAfterSeconds: Math.max(0, Math.ceil((hit.resetAt - now()) / 1000)),
    };
  },
  refund: (key) => store.decrement(key),
  reset: (key) => store.reset(key),
});
