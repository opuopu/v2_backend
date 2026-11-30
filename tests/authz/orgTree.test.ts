import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findMany, notify } = vi.hoisted(() => ({ findMany: vi.fn(), notify: vi.fn(async () => 0) }));
vi.mock('../../src/lib/prisma', () => ({ prisma: { orgUnit: { findMany }, $executeRawUnsafe: notify } }));

import { getOrgTree, invalidateOrgTree, ORG_TREE_MAX_AGE_MS } from '../../src/authz/orgTree';
import { ORG_TREE_CHANNEL } from '../../src/authz/orgTreeSync';

const row = (id: string) => ({
  id,
  type: 'TEAM',
  departmentKind: null,
  parentId: null,
  isActive: true,
});

describe('org tree cache', () => {
  beforeEach(() => {
    invalidateOrgTree();
    findMany.mockReset();
  });

  it('loads once and serves later calls from memory', async () => {
    findMany.mockResolvedValue([row('a')]);
    const [t1, t2] = await Promise.all([getOrgTree(), getOrgTree()]);
    const t3 = await getOrgTree();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(t1.get('a')?.id).toBe('a');
    expect(t2).toBe(t1);
    expect(t3).toBe(t1);
  });

  it('ADR 0054: a change tells the other processes through NOTIFY', () => {
    notify.mockClear();
    invalidateOrgTree();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]).toEqual([expect.stringContaining('pg_notify'), ORG_TREE_CHANNEL]);
  });

  it('ADR 0054: a cached tree older than the backstop is loaded again', async () => {
    findMany.mockResolvedValueOnce([row('a')]).mockResolvedValueOnce([row('b')]);
    const t0 = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const first = await getOrgTree();
      clock.mockReturnValue(t0 + ORG_TREE_MAX_AGE_MS - 1);
      expect(await getOrgTree()).toBe(first);
      clock.mockReturnValue(t0 + ORG_TREE_MAX_AGE_MS + 1);
      expect((await getOrgTree()).has('b')).toBe(true);
      expect(findMany).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('invalidateOrgTree makes the next call reload', async () => {
    findMany.mockResolvedValueOnce([row('a')]).mockResolvedValueOnce([row('b')]);
    await getOrgTree();
    invalidateOrgTree();
    const fresh = await getOrgTree();
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(fresh.has('b')).toBe(true);
    expect(fresh.has('a')).toBe(false);
  });

  it('a tree invalidated while loading is not kept', async () => {
    let release: (rows: unknown[]) => void = () => {};
    findMany.mockReturnValueOnce(new Promise((res) => (release = res))).mockResolvedValueOnce([row('b')]);
    const pending = getOrgTree();
    invalidateOrgTree();
    release([row('a')]);
    await pending;
    const next = await getOrgTree();
    expect(next.has('b')).toBe(true);
  });
});
