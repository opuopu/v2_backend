import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('../../src/lib/prisma', () => ({ prisma: { orgUnit: { findMany } } }));

import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';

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
