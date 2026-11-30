import AppError from '../../errors/AppError';
import type { RateLimiter } from '../../lib/rateLimiter';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';

// Per person, per minute. Every call fans out to Centrifugo, to PostgreSQL searches or to up to
// 15 other people, so a runaway script is stopped here and not by the database.
// ADR 0054: the counters are shared by every API process (rate_limit_counters), so a limit is not multiplied
// by the process count. The chat send, typing and @all limits use the same store.

export const chatRateLimitStore = newSharedRateLimitStore();
const make = (name: string, max: number): RateLimiter => createSharedRateLimiter(chatRateLimitStore, `chat-${name}`, { max, windowMs: 60_000 });

export const LIMITS = { actions: 120, search: 60, presence: 30, preview: 30 } as const;

const actionLimiter = make('actions', LIMITS.actions);
const searchLimiter = make('search', LIMITS.search);
const presenceLimiter = make('presence', LIMITS.presence);
const previewLimiter = make('preview', LIMITS.preview);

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
