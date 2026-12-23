import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

const reportError = vi.fn();
vi.mock('../../src/lib/sentry', () => ({ reportError: (...a: unknown[]) => reportError(...a), initSentry: vi.fn(), flushSentry: vi.fn() }));

import app from '../../src/app';
import AppError from '../../src/errors/AppError';
import { prisma } from '../../src/lib/prisma';
import globalErrorHandler from '../../src/middlewares/globalErrorhandler';

afterEach(() => {
  vi.restoreAllMocks();
  reportError.mockReset();
});

describe('ADR 0114: health checks the database', () => {
  it('is 200 with db ok while the database answers', async () => {
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ '?column?': 1 }] as never);
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.db).toBe('ok');
    expect(typeof res.body.uptime).toBe('number');
  });

  it('is 503 when the database does not answer in 3 seconds', async () => {
    vi.useFakeTimers();
    vi.spyOn(prisma, '$queryRaw').mockReturnValue(new Promise(() => undefined) as never);
    const pending = request(app).get('/api/v1/health').then((r) => r);
    await vi.advanceTimersByTimeAsync(3100);
    vi.useRealTimers();
    const res = await pending;
    expect(res.status).toBe(503);
  });

  it('is 503 with db down when the database fails, and says nothing more', async () => {
    vi.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('connection refused at 10.0.0.5'));
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', db: 'down' });
  });
});

describe('ADR 0114: only unexpected errors go to Sentry', () => {
  const appThatThrows = (err: unknown) => {
    const a = express();
    a.get('/x/:id', (req, _res, next) => {
      (req as unknown as { user: { id: string } }).user = { id: 'u1' };
      next(err);
    });
    a.use(globalErrorHandler);
    return a;
  };

  it('reports a 500 with the route pattern and the user id', async () => {
    const res = await request(appThatThrows(new Error('boom'))).get('/x/42?secret=1');
    expect(res.status).toBe(500);
    expect(reportError).toHaveBeenCalledTimes(1);
    const [err, ctx] = reportError.mock.calls[0];
    expect((err as Error).message).toBe('boom');
    expect(ctx).toEqual({ method: 'GET', path: '/x/:id', userId: 'u1' });
  });

  it('does not report an expected refusal (4xx)', async () => {
    const res = await request(appThatThrows(new AppError(403, 'No'))).get('/x/1');
    expect(res.status).toBe(403);
    expect(reportError).not.toHaveBeenCalled();
  });
});

describe('ADR 0114: without SENTRY_DSN nothing is sent', () => {
  it('reportError is a no-op and never throws', async () => {
    const real = await vi.importActual<typeof import('../../src/lib/sentry')>('../../src/lib/sentry');
    delete process.env.SENTRY_DSN;
    real.initSentry('api');
    expect(real.sentryEnabled()).toBe(false);
    expect(() => real.reportError(new Error('x'))).not.toThrow();
  });
});
