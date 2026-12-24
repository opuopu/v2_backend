import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApiRateLimit } from '../../src/middlewares/apiRateLimit';
import { PgRateLimitStore } from '../../src/lib/pgRateLimitStore';
import { MemoryRateLimitStore, type RateLimitStore } from '../../src/lib/rateLimiter';
import { createTestPrisma } from '../helpers/db';

// ADR 0119: the general request limit on /api/v1, per signed-in person and per IP without a session, and req.ip
// behind the proxy. The suite runs with the app's own limits off (tests/setup-env.ts); these build their own.

const token = (userId: string) => jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret');
const id = () => crypto.randomUUID();

/** A small app with the real middleware in front, behind one proxy like production (TRUST_PROXY=1). */
const appWith = (store: RateLimitStore, userMax: number, ipMax: number) => {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/v1', createApiRateLimit({ store, userMax, ipMax }));
  app.all('/api/v1/*', (req, res) => res.json({ ip: req.ip }));
  return app;
};

describe('general request limit (ADR 0119)', () => {
  it('counts a signed-in person by their id, from any IP, and answers 429 with the wait', async () => {
    const app = appWith(new MemoryRateLimitStore(), 3, 1000);
    const me = token(id());
    for (let i = 0; i < 3; i++) expect((await request(app).get('/api/v1/work').set('Authorization', me).set('X-Forwarded-For', `10.0.0.${i}`)).status).toBe(200);
    const over = await request(app).get('/api/v1/work').set('Authorization', `Bearer ${me}`).set('X-Forwarded-For', '10.0.0.9');
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect(over.body).toMatchObject({ success: false, message: expect.stringMatching(/^Too many requests\. Try again in \d+ seconds\.$/) });
    // Someone else on the same office IP is not held up.
    expect((await request(app).get('/api/v1/work').set('Authorization', token(id())).set('X-Forwarded-For', '10.0.0.9')).status).toBe(200);
  });

  it('counts requests without a valid session by IP; a bad token counts as no session', async () => {
    const app = appWith(new MemoryRateLimitStore(), 1000, 2);
    expect((await request(app).post('/api/v1/auth/login').set('X-Forwarded-For', '203.0.113.7')).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/refresh-token').set('Authorization', 'not-a-token').set('X-Forwarded-For', '203.0.113.7')).status).toBe(200);
    const over = await request(app).post('/api/v1/auth/login').set('X-Forwarded-For', '203.0.113.7');
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
    expect((await request(app).post('/api/v1/auth/login').set('X-Forwarded-For', '203.0.113.8')).status).toBe(200);
    // A signed-in person from the blocked IP still gets in: the two limits are separate.
    expect((await request(app).get('/api/v1/work').set('Authorization', token(id())).set('X-Forwarded-For', '203.0.113.7')).status).toBe(200);
  });

  it('leaves the health check and CORS preflight out, and a max of 0 turns a limit off', async () => {
    const app = appWith(new MemoryRateLimitStore(), 1, 1);
    for (let i = 0; i < 5; i++) expect((await request(app).get('/api/v1/health')).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await request(app).options('/api/v1/work')).status).toBe(200);
    const off = appWith(new MemoryRateLimitStore(), 0, 0);
    for (let i = 0; i < 5; i++) expect((await request(off).get('/api/v1/work').set('Authorization', token('u-off'))).status).toBe(200);
  });

  it('uses the address the proxy saw, never one the client wrote in X-Forwarded-For', async () => {
    const app = appWith(new MemoryRateLimitStore(), 1000, 1000);
    // nginx appends the address it took from CF-Connecting-IP; anything before it came from the client.
    const res = await request(app).get('/api/v1/work').set('X-Forwarded-For', '6.6.6.6, 198.51.100.23');
    expect(res.body.ip).toBe('198.51.100.23');
    // So a client cannot dodge the IP limit by sending a new X-Forwarded-For each time.
    const tight = appWith(new MemoryRateLimitStore(), 1000, 1);
    expect((await request(tight).get('/api/v1/x').set('X-Forwarded-For', '1.1.1.1, 198.51.100.24')).status).toBe(200);
    expect((await request(tight).get('/api/v1/x').set('X-Forwarded-For', '2.2.2.2, 198.51.100.24')).status).toBe(429);
  });
});

// Runs against the dev database from .env: two stores stand for two API processes sharing rate_limit_counters.
describe('shared between API processes', () => {
  const db = createTestPrisma();
  const user = id();
  afterAll(async () => {
    await new PgRateLimitStore(db).reset(`api-user:${user}`);
    await db.$disconnect();
  });

  it('one count across processes', async () => {
    const one = appWith(new PgRateLimitStore(db), 2, 1000);
    const two = appWith(new PgRateLimitStore(db), 2, 1000);
    expect((await request(one).get('/api/v1/work').set('Authorization', token(user))).status).toBe(200);
    expect((await request(two).get('/api/v1/work').set('Authorization', token(user))).status).toBe(200);
    expect((await request(one).get('/api/v1/work').set('Authorization', token(user))).status).toBe(429);
  });
});
