import { describe, expect, it, vi } from 'vitest';
import { applyPlan, type MigrationDb } from '../../scripts/migrate-legacy/apply';
import { buildPlan, mapPermissions, mapPosition, mapStatus } from '../../scripts/migrate-legacy/plan';
import type { LegacyData, LegacyUser } from '../../scripts/migrate-legacy/types';

const HASH = `$2b$12$${'a'.repeat(53)}`;
const user = (over: Partial<LegacyUser> & { _id: string }): LegacyUser => ({
  employeeId: `E${over._id}`,
  fullName: `Person ${over._id}`,
  email: `P${over._id}@Example.com`,
  passwordHash: HASH,
  emailVerified: null,
  accountStatus: 'ACTIVE',
  role: 'OPERATION_MEMBER',
  designationId: 'd1',
  serviceId: null,
  departmentId: null,
  ...over,
});

const fixture = (): LegacyData => ({
  departments: [
    { _id: 'dSales', name: 'Sales' },
    { _id: 'dOps', name: 'Operation' },
    { _id: 'dBpu', name: 'BPU' },
  ],
  services: [
    { _id: 's1', name: 'Design', departmentId: 'dOps', serviceManagerId: 'u-mgr' },
    { _id: 's2', name: 'Video', departmentId: 'dOps', serviceManagerId: null },
  ],
  teams: [
    { _id: 't1', name: 'Alpha', serviceId: 's1', departmentId: 'dOps' },
    { _id: 't2', name: 'Closers', serviceId: null, departmentId: 'dSales' },
    { _id: 't3', name: 'Orphan', serviceId: null, departmentId: null },
  ],
  designations: [
    { _id: 'd1', name: 'Graphic Designer' },
    { _id: 'd2', name: 'graphic designer' }, // same name from another service
    { _id: 'd3', name: 'Sales Executive' },
  ],
  users: [
    user({ _id: 'u-sa', role: 'SUPER_ADMIN' }),
    user({ _id: 'u-admin', role: 'ADMIN' }),
    user({ _id: 'u-mgr', serviceId: 's1' }),
    user({ _id: 'u-lead' }),
    user({ _id: 'u-co', designationId: 'd2' }),
    user({ _id: 'u-mem' }),
    user({ _id: 'u-sales', role: 'SALES_MEMBER', designationId: 'd3', accountStatus: 'PENDING' }),
    user({ _id: 'u-off', accountStatus: 'DEACTIVE' }),
    user({ _id: 'u-noteam', serviceId: 's2' }),
  ],
  userTeams: [
    { _id: 'x1', userId: 'u-lead', teamId: 't1', responsibility: 'Leader' },
    { _id: 'x2', userId: 'u-co', teamId: 't1', responsibility: 'Coleader' },
    { _id: 'x3', userId: 'u-mem', teamId: 't1', responsibility: 'Member' },
    { _id: 'x4', userId: 'u-sales', teamId: 't2', responsibility: 'Member' },
    { _id: 'x5', userId: 'u-admin', teamId: 't1', responsibility: 'Member' },
  ],
  permissions: [
    // The UPDATE_SHEET row carries the issue defaults too; only its message flags count.
    { _id: 'p1', userId: 'u-lead', name: 'UPDATE_SHEET', isIssueUpdatAllowed: true, isIssueCreateAllowed: false, isMessageCreateAllowed: true, isMessageTLCheckAllowed: true, isMessageDoneByAllowed: false },
    { _id: 'p2', userId: 'u-lead', name: 'ISSUE_SHEET', isIssueUpdatAllowed: true, isIssueCreateAllowed: true, isMessageCreateAllowed: false, isMessageTLCheckAllowed: false, isMessageDoneByAllowed: false },
    { _id: 'p3', userId: 'u-admin', name: 'UPDATE_SHEET', isIssueUpdatAllowed: false, isIssueCreateAllowed: false, isMessageCreateAllowed: true, isMessageTLCheckAllowed: false, isMessageDoneByAllowed: false },
  ],
  profiles: [
    { _id: 'pr1', name: 'app_one' },
    { _id: 'pr2', name: 'App_One' },
    { _id: 'pr3', name: 'app_two' },
  ],
});

describe('mapping rules', () => {
  it('maps status', () => {
    expect(mapStatus('PENDING')).toBe('INVITED');
    expect(mapStatus('ACTIVE')).toBe('ACTIVE');
    expect(mapStatus('DEACTIVE')).toBe('BLOCKED');
    expect(mapStatus('???')).toBeNull();
  });

  it('maps Leader to HEAD, Coleader to DEPUTY, Member to MEMBER', () => {
    expect([mapPosition('Leader'), mapPosition('Coleader'), mapPosition('Member')]).toEqual(['HEAD', 'DEPUTY', 'MEMBER']);
  });

  it('gives one grant per true flag of the tool the row names', () => {
    const base = { _id: 'p', userId: 'u', isIssueUpdatAllowed: true, isIssueCreateAllowed: true, isMessageCreateAllowed: true, isMessageTLCheckAllowed: true, isMessageDoneByAllowed: true };
    expect(mapPermissions({ ...base, name: 'UPDATE_SHEET' })).toEqual(['UPDATE_SHEET_CREATE', 'UPDATE_SHEET_TL_CHECK', 'UPDATE_SHEET_DONE']);
    expect(mapPermissions({ ...base, name: 'ISSUE_SHEET' })).toEqual(['ISSUE_CREATE', 'ISSUE_UPDATE']);
    expect(mapPermissions({ ...base, name: 'OTHER' })).toEqual([]);
  });
});

describe('buildPlan', () => {
  const plan = buildPlan(fixture());

  it('maps roles and statuses, lower-cases email, and leaves ADMIN for review', () => {
    const by = (id: string) => plan.users.find((u) => u.legacyId === id)!;
    expect(by('u-sa').systemRole).toBe('SUPER_ADMIN');
    expect(by('u-lead').systemRole).toBe('USER');
    expect(by('u-sales').accountStatus).toBe('INVITED');
    expect(by('u-off').accountStatus).toBe('BLOCKED');
    expect(by('u-lead').email).toBe('pu-lead@example.com');
    expect(plan.users.find((u) => u.legacyId === 'u-admin')).toBeUndefined();
    expect(plan.adminReview.map((r) => r.legacyId)).toEqual(['u-admin']);
  });

  it('can import ADMIN users as Viewers once a human decided', () => {
    const viewer = buildPlan(fixture(), { admins: 'viewer' });
    expect(viewer.users.find((u) => u.legacyId === 'u-admin')!.systemRole).toBe('VIEWER');
    expect(viewer.adminReview).toHaveLength(0);
  });

  it('keeps a valid password hash, drops it for an invited user, and drops an unknown format', () => {
    expect(plan.users.find((u) => u.legacyId === 'u-lead')!.passwordHash).toBe(HASH);
    expect(plan.users.find((u) => u.legacyId === 'u-sales')!.passwordHash).toBeNull();
    const bad = fixture();
    bad.users[3].passwordHash = 'plain-text';
    const p = buildPlan(bad);
    expect(p.users.find((u) => u.legacyId === 'u-lead')!.passwordHash).toBeNull();
    expect(p.warnings.join()).toContain('password hash in an unknown format');
  });

  it('builds the tree: lines under Operation, teams under their line or Sales, BPU and orphans skipped', () => {
    expect(plan.units.map((u) => [u.name, u.type, u.parent])).toEqual([
      ['Design', 'SERVICE_LINE', 'dept:OPERATION'],
      ['Video', 'SERVICE_LINE', 'dept:OPERATION'],
      ['Alpha', 'TEAM', 'svc:s1'],
      ['Closers', 'TEAM', 'dept:SALES'],
    ]);
    expect(plan.warnings.join()).toContain('Orphan');
    expect(plan.warnings.join()).toContain('other than Sales and Operation');
  });

  it('maps team roles and makes the service manager HEAD of the line', () => {
    const pos = (u: string, unit: string) => plan.memberships.find((m) => m.userLegacyId === u && m.unitKey === unit)?.position;
    expect(pos('u-lead', 'team:t1')).toBe('HEAD');
    expect(pos('u-co', 'team:t1')).toBe('DEPUTY');
    expect(pos('u-mem', 'team:t1')).toBe('MEMBER');
    expect(pos('u-mgr', 'svc:s1')).toBe('HEAD');
  });

  it('puts a person with no team into their line, and gives nothing to ADMIN or Super Admin', () => {
    expect(plan.memberships.find((m) => m.userLegacyId === 'u-noteam')).toMatchObject({ unitKey: 'svc:s2', position: 'MEMBER' });
    expect(plan.memberships.some((m) => m.userLegacyId === 'u-admin')).toBe(false);
    expect(plan.memberships.some((m) => m.userLegacyId === 'u-sa')).toBe(false);
  });

  it('allows one HEAD per unit: a second leader becomes Deputy', () => {
    const d = fixture();
    d.users.push(user({ _id: 'u-second' }));
    d.userTeams.push({ _id: 'x9', userId: 'u-second', teamId: 't1', responsibility: 'Leader' });
    const p = buildPlan(d);
    const heads = p.memberships.filter((m) => m.unitKey === 'team:t1' && m.position === 'HEAD');
    expect(heads).toHaveLength(1);
    expect(p.warnings.join()).toContain('more than one leader');
  });

  it('merges same-name designations (any case) into one and points users at it', () => {
    expect(plan.designations.map((d) => d.name)).toEqual(['Graphic Designer', 'Sales Executive']);
    expect(plan.designations[0].mergedLegacyIds).toEqual(['d2']);
    expect(plan.users.find((u) => u.legacyId === 'u-co')!.designationName).toBe('Graphic Designer');
  });

  it('writes one permission row per true flag, only for kept users', () => {
    expect(plan.permissions.map((p) => `${p.userLegacyId}:${p.permission}`)).toEqual([
      'u-lead:UPDATE_SHEET_CREATE',
      'u-lead:UPDATE_SHEET_TL_CHECK',
      'u-lead:ISSUE_CREATE',
      'u-lead:ISSUE_UPDATE',
    ]);
  });

  it('copies profiles once per name, ignoring case', () => {
    expect(plan.profiles.map((p) => p.name)).toEqual(['app_one', 'app_two']);
  });

  it('never carries the dropped personal fields or a hash into the review file or warnings', () => {
    const text = JSON.stringify({ review: plan.adminReview, warnings: plan.warnings });
    expect(text).not.toContain(HASH);
    expect(text).not.toMatch(/phone|address|nick|birth/i);
  });
});

// ── An in-memory database, enough to prove a second run changes nothing ──
const memoryDb = () => {
  type Row = Record<string, any>;
  const t: Record<string, Row[]> = { designation: [], orgUnit: [], user: [], membership: [], userToolPermission: [], profile: [] };
  let n = 0;
  const lc = (v: unknown) => String(v).toLowerCase();
  const match = (r: Row, where: Row): boolean => {
    if (where.OR) return where.OR.some((w: Row) => match(r, w));
    return Object.entries(where).every(([k, v]: [string, any]) =>
      v && typeof v === 'object' && 'equals' in v ? lc(r[k]) === lc(v.equals) : r[k] === v,
    );
  };
  const delegate = (name: string) => ({
    findFirst: async ({ where }: Row) => t[name].find((r) => match(r, where)) ?? null,
    create: async ({ data }: Row) => {
      const row = { id: `id-${++n}`, legacyId: null, ...data };
      if (name === 'orgUnit' && t.orgUnit.some((r) => r.parentId === row.parentId && r.name === row.name)) throw new Error('unique');
      t[name].push(row);
      return row;
    },
    update: async ({ where, data }: Row) => Object.assign(t[name].find((r) => r.id === where.id)!, data),
  });
  const db: any = {
    designation: delegate('designation'),
    orgUnit: delegate('orgUnit'),
    user: delegate('user'),
    membership: delegate('membership'),
    userToolPermission: delegate('userToolPermission'),
    profile: delegate('profile'),
    $transaction: async (fn: (tx: any) => Promise<unknown>) => {
      const snap = JSON.stringify(t);
      try {
        return await fn(db);
      } catch (e) {
        Object.assign(t, JSON.parse(snap));
        throw e;
      }
    },
  };
  t.orgUnit.push({ id: 'sales', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, name: 'Sales', legacyId: null });
  t.orgUnit.push({ id: 'ops', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, name: 'Operation', legacyId: null });
  return { db: db as MigrationDb, t };
};

describe('applyPlan', () => {
  const plan = buildPlan(fixture());

  it('a dry run writes nothing and counts what it would create', async () => {
    const { db, t } = memoryDb();
    const counts = await applyPlan(db, plan, false);
    expect(t.user).toHaveLength(0);
    expect(t.designation).toHaveLength(0);
    expect(t.orgUnit).toHaveLength(2);
    expect(counts.users).toEqual({ planned: plan.users.length, created: plan.users.length, existing: 0 });
    expect(counts.memberships.created).toBe(plan.memberships.length);
  });

  it('the real run writes the rows with old ids kept', async () => {
    const { db, t } = memoryDb();
    const counts = await applyPlan(db, plan, true);
    expect(counts.users.created).toBe(plan.users.length);
    expect(t.user.every((u) => !!u.legacyId)).toBe(true);
    expect(t.orgUnit.filter((u) => u.legacyId)).toHaveLength(4);
    expect(t.designation).toHaveLength(2);
    expect(t.user.find((u) => u.legacyId === 'u-co')!.designationId).toBe(t.designation[0].id);
    const alpha = t.orgUnit.find((u) => u.name === 'Alpha')!;
    const design = t.orgUnit.find((u) => u.name === 'Design')!;
    expect(alpha.parentId).toBe(design.id);
    expect(t.orgUnit.find((u) => u.name === 'Closers')!.parentId).toBe('sales');
  });

  it('a second run creates nothing', async () => {
    const { db, t } = memoryDb();
    await applyPlan(db, plan, true);
    const sizes = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.length]));
    const again = await applyPlan(db, plan, true);
    expect(Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.length]))).toEqual(sizes);
    for (const c of Object.values(again)) expect(c.created).toBe(0);
    expect(again.users.existing).toBe(plan.users.length);
  });

  it('never overwrites an account that already exists', async () => {
    const { db, t } = memoryDb();
    t.user.push({ id: 'pre', legacyId: null, email: 'pu-lead@example.com', employeeId: 'other', passwordHash: 'keep-me', systemRole: 'SUPER_ADMIN' });
    await applyPlan(db, plan, true);
    const pre = t.user.find((u) => u.id === 'pre')!;
    expect(pre.passwordHash).toBe('keep-me');
    expect(pre.systemRole).toBe('SUPER_ADMIN');
    expect(pre.legacyId).toBe('u-lead');
    expect(t.user.filter((u) => u.email === 'pu-lead@example.com')).toHaveLength(1);
  });

  it('stops with a clear message when the departments are missing, and writes nothing', async () => {
    const { db, t } = memoryDb();
    t.orgUnit.length = 0;
    await expect(applyPlan(db, plan, true)).rejects.toThrow('db:seed');
    expect(t.user).toHaveLength(0);
  });

  it('rolls everything back when one write fails part way', async () => {
    const { db, t } = memoryDb();
    const original = db.membership.create;
    db.membership.create = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(applyPlan(db, plan, true)).rejects.toThrow('boom');
    expect(t.user).toHaveLength(0);
    expect(t.orgUnit).toHaveLength(2);
    db.membership.create = original;
  });
});
