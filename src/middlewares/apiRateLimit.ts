import type { Request, RequestHandler } from 'express';
import config from '../config';
import type { RateLimiter, RateLimitStore } from '../lib/rateLimiter';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../lib/sharedRateLimit';
import { readToken, verifyToken } from './requireActor';

// ADR 0119: a general request limit on every /api/v1 route, on top of the limits each feature has.
// A request with a valid access token counts against its person, so people behind one office IP do not share it;
// any other request (login, refresh, invite and reset links, a bad or expired token) counts against its IP.
// The token is only checked here, not loaded: requireActor still decides who may do what.

const WINDOW_MS = 60_000;
/** Docker and uptime checks: no counter write per check. */
const EXEMPT = new Set(['/health']);

export type ApiLimitOptions = { store: RateLimitStore; userMax: number; ipMax: number };

export const TOO_MANY = (seconds: number) => `Too many requests. Try again in ${seconds} seconds.`;

/** Builds the middleware; a max of 0 turns that limit off. */
export const createApiRateLimit = ({ store, userMax, ipMax }: ApiLimitOptions): RequestHandler => {
  const users: RateLimiter | null = userMax > 0 ? createSharedRateLimiter(store, 'api-user', { max: userMax, windowMs: WINDOW_MS }) : null;
  const ips: RateLimiter | null = ipMax > 0 ? createSharedRateLimiter(store, 'api-ip', { max: ipMax, windowMs: WINDOW_MS }) : null;
  const keyOf = (req: Request): { limiter: RateLimiter | null; key: string } => {
    const token = readToken(req);
    const payload = token ? verifyToken(token) : null;
    return payload ? { limiter: users, key: payload.userId } : { limiter: ips, key: req.ip ?? 'unknown' };
  };
  return async (req, res, next) => {
    if (req.method === 'OPTIONS' || EXEMPT.has(req.path)) return next();
    const { limiter, key } = keyOf(req);
    if (!limiter) return next();
    try {
      const hit = await limiter.consume(key);
      if (hit.allowed) return next();
      const seconds = Math.max(1, hit.retryAfterSeconds);
      const message = TOO_MANY(seconds);
      res.status(429).set('Retry-After', String(seconds)).json({ success: false, message, errorSources: [{ path: '', message }], stack: null });
    } catch (err) {
      next(err);
    }
  };
};

export const apiRateLimit: RequestHandler = createApiRateLimit({
  store: newSharedRateLimitStore(),
  userMax: config.api_user_limit_per_min,
  ipMax: config.api_ip_limit_per_min,
});
