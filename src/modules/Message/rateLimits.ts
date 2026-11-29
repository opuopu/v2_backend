import AppError from '../../errors/AppError';
import { createRateLimiter, MemoryRateLimitStore, type RateLimiter } from '../../lib/rateLimiter';

// Per person, per minute. Every call fans out to Centrifugo, to PostgreSQL searches or to up to
// 15 other people, so a runaway script is stopped here and not by the database.
// The counters live in this process, which is right for one API instance. With several
// instances each would count on its own; move the store to PostgreSQL or Redis before scaling out.

const make = (max: number): RateLimiter => createRateLimiter(new MemoryRateLimitStore(), { max, windowMs: 60_000 });

export const LIMITS = { actions: 120, search: 60, presence: 30, preview: 30 } as const;

const actionLimiter = make(LIMITS.actions);
const searchLimiter = make(LIMITS.search);
const presenceLimiter = make(LIMITS.presence);
const previewLimiter = make(LIMITS.preview);

const enforce = async (limiter: RateLimiter, key: string, message: string): Promise<void> => {
  const result = await limiter.consume(key);
  if (!result.allowed) throw new AppError(429, `${message} Try again in ${result.retryAfterSeconds} seconds.`);
};

/** Edit, delete, react and pin. */
export const limitActions = (userId: string) => enforce(actionLimiter, userId, 'You are doing that too fast.');
export const limitSearch = (userId: string) => enforce(searchLimiter, userId, 'Too many searches.');
/** Link previews that need a real fetch of an outside page. */
export const limitPreview = (userId: string) => enforce(previewLimiter, userId, 'Too many link previews.');
export const limitPresence = (userId: string) => enforce(presenceLimiter, userId, 'Too many requests.');
