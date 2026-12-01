import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { apiProcessCount, DEFAULT_API_PROCESSES, poolShare, processEnv } from '../../src/lib/apiCluster';
import { listenOrgTree, ORG_TREE_CHANNEL, stopOrgTreeListener } from '../../src/authz/orgTreeSync';

// ADR 0054 (T-248): several API processes share one connection budget and one org tree.

describe('API process settings', () => {
  it('reads API_PROCESSES, default 3, and ignores bad values', () => {
    expect(DEFAULT_API_PROCESSES).toBe(3);
    expect(apiProcessCount({})).toBe(3);
    expect(apiProcessCount({ API_PROCESSES: '1' })).toBe(1);
    expect(apiProcessCount({ API_PROCESSES: '4' })).toBe(4);
    for (const bad of ['0', '-2', '2.5', 'abc', '99']) expect(apiProcessCount({ API_PROCESSES: bad })).toBe(3);
  });

  it('splits the API pools between the processes so the total stays in budget', () => {
    expect(processEnv({ DB_POOL_MAX: '15', PGBOSS_POOL_MAX: '5' }, 3)).toEqual({ DB_POOL_MAX: '5', PGBOSS_POOL_MAX: '2' });
    expect(processEnv({ DB_POOL_MAX: '15', PGBOSS_POOL_MAX: '5' }, 1)).toEqual({ DB_POOL_MAX: '15', PGBOSS_POOL_MAX: '5' });
    expect(processEnv({}, 4)).toEqual({ DB_POOL_MAX: '5', PGBOSS_POOL_MAX: '2' });
    expect(poolShare(15, 3) * 3).toBeLessThanOrEqual(15);
    expect(poolShare(3, 8)).toBe(2);
  });
});

describe('org tree changes reach every process', () => {
  // tests/setup-env.ts sets a placeholder DATABASE_URL; the real one is in .env (as in tests/helpers/db.ts).
  const url = dotenv.parse(fs.readFileSync(path.join(__dirname, '../../.env'))).DATABASE_URL;
  afterAll(() => stopOrgTreeListener());

  it('a NOTIFY from another connection runs the listener', async () => {
    let calls = 0;
    listenOrgTree(() => {
      calls += 1;
    }, url);
    const other = new Client({ connectionString: url });
    await other.connect();
    try {
      // The listener connects in the background: notify until it has heard one.
      const until = Date.now() + 10_000;
      while (calls === 0 && Date.now() < until) {
        await other.query(`SELECT pg_notify('${ORG_TREE_CHANNEL}', '')`);
        await new Promise((r) => setTimeout(r, 200));
      }
    } finally {
      await other.end();
    }
    expect(calls).toBeGreaterThan(0);
  });
});
