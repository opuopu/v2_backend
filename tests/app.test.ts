import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app';
import { loadConfig } from '../src/config';

describe('app', () => {
  it('health returns 200 with status ok', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('unknown route returns the 404 JSON envelope', async () => {
    const res = await request(app).get('/api/v1/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(typeof res.body.message).toBe('string');
  });
});

describe('config', () => {
  it('rejects a missing required variable', () => {
    const { DATABASE_URL: _omitted, ...rest } = process.env;
    expect(() => loadConfig(rest)).toThrow(/DATABASE_URL/);
  });
});
