import crypto from 'crypto';
import type { PrismaClient } from '../../generated/prisma/client';
import type { RateLimitHit, RateLimitStore } from './rateLimiter';

type RawClient = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

// Keys hold employee IDs and client IPs; only their hash is stored.
const hashKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

/**
 * Fixed-window counters in the rate_limit_counters table, shared by every API process (ADR 0015).
 * Each attempt is one atomic upsert; a row whose window has ended is restarted by the same statement.
 * Time comes from the app clock so tests can move it; small clock drift between hosts only shifts
 * a window's end by that drift.
 */
export class PgRateLimitStore implements RateLimitStore {
  constructor(
    private readonly db: RawClient,
    private readonly now: () => number = Date.now,
  ) {}

  async increment(key: string, windowMs: number): Promise<RateLimitHit> {
    const now = new Date(this.now());
    const resetAt = new Date(now.getTime() + windowMs);
    const rows = await this.db.$queryRaw<Array<{ count: number; resetAt: Date }>>`
      INSERT INTO "rate_limit_counters" ("key", "count", "resetAt")
      VALUES (${hashKey(key)}, 1, ${resetAt})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "rate_limit_counters"."resetAt" <= ${now}
                       THEN 1 ELSE "rate_limit_counters"."count" + 1 END,
        "resetAt" = CASE WHEN "rate_limit_counters"."resetAt" <= ${now}
                         THEN EXCLUDED."resetAt" ELSE "rate_limit_counters"."resetAt" END
      RETURNING "count", "resetAt"`;
    const row = rows[0];
    if (!row) throw new Error('rate limit upsert returned no row');
    return { count: Number(row.count), resetAt: new Date(row.resetAt).getTime() };
  }

  async decrement(key: string): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "rate_limit_counters" SET "count" = "count" - 1
      WHERE "key" = ${hashKey(key)} AND "count" > 0`;
  }

  /** Reads the key's live window without counting an attempt; null when there is none or it has ended. */
  async peek(key: string): Promise<RateLimitHit | null> {
    const rows = await this.db.$queryRaw<Array<{ count: number; resetAt: Date }>>`
      SELECT "count", "resetAt" FROM "rate_limit_counters"
      WHERE "key" = ${hashKey(key)} AND "resetAt" > ${new Date(this.now())}`;
    const row = rows[0];
    return row ? { count: Number(row.count), resetAt: new Date(row.resetAt).getTime() } : null;
  }

  async reset(key: string): Promise<void> {
    await this.db.$executeRaw`DELETE FROM "rate_limit_counters" WHERE "key" = ${hashKey(key)}`;
  }
}

/** Deletes counters whose window has ended. Run by the worker; returns the number removed. */
export const deleteExpiredRateLimitCounters = (db: RawClient, now: Date = new Date()): Promise<number> =>
  db.$executeRaw`DELETE FROM "rate_limit_counters" WHERE "resetAt" <= ${now}`;
