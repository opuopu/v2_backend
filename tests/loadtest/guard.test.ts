import { describe, expect, it } from 'vitest';
import { isLocalUrl, loadEnvironmentProblem } from '../../scripts/loadtest/guard';

// ADR 0051 (T-228): load data and load traffic never reach production or a non-local stack.

const local = 'postgresql://u:p@localhost:5433/portal_dev';

describe('load-test guard', () => {
  it('refuses NODE_ENV=production, with no override', () => {
    expect(loadEnvironmentProblem({ NODE_ENV: 'production', DATABASE_URL: local })).toMatch(/production/);
  });

  it('refuses a database that is not on this machine, including a compose service name', () => {
    expect(loadEnvironmentProblem({ NODE_ENV: 'development', DATABASE_URL: 'postgresql://u:p@db.example.com:5432/x' })).toMatch(/localhost/);
    expect(loadEnvironmentProblem({ NODE_ENV: 'development', DATABASE_URL: 'postgresql://u:p@postgres:5432/x' })).toMatch(/localhost/);
    expect(loadEnvironmentProblem({ NODE_ENV: 'development' })).toMatch(/localhost/);
  });

  it('refuses a non-local API or Centrifugo URL', () => {
    expect(loadEnvironmentProblem({ DATABASE_URL: local }, { LOADTEST_API_URL: 'https://portal.example.com/api/v1' })).toMatch(/LOADTEST_API_URL/);
  });

  it('allows a local stack', () => {
    expect(loadEnvironmentProblem({ NODE_ENV: 'development', DATABASE_URL: local }, { api: 'http://127.0.0.1:5000', ws: 'http://[::1]:8000' })).toBeNull();
    expect(isLocalUrl('not a url')).toBe(false);
  });
});
