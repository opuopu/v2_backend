import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, counters } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    sources: [] as Row[],
    projects: [] as Row[],
    issues: [] as Row[],
    users: [] as Row[],
    aliases: [] as Row[],
    profiles: [] as Row[],
    tree: [] as Row[],
    audits: [] as Row[],
  };
  const counters = { projectWrites: 0 };
  let seq = 0;
  const id = () => `93000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matchSource = (s: Row, where: Row = {}) =>
    (where.isCurrent === undefined || s.isCurrent === where.isCurrent) &&
    (where.id === undefined || s.id === where.id) &&
    (where.month === undefined || s.month.getTime() === where.month.getTime());
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    $executeRaw: async () => 0,
    orgUnit: { findMany: async () => db.tree, findUnique: async ({ where }: Row) => db.tree.find((n) => n.id === where.id) ?? null },
    sheetSource: {
      findFirst: async ({ where, orderBy }: Row = {}) => {
        const rows = db.sources.filter((s) => matchSource(s, where));
        if (orderBy?.month === 'desc') rows.sort((a, b) => b.month.getTime() - a.month.getTime());
        return rows[0] ?? null;
      },
      findUnique: async ({ where }: Row) => db.sources.find((s) => matchSource(s, where)) ?? null,
      create: async ({ data }: Row) => {
        const row = { id: id(), lastSyncAt: null, lastError: null, createdAt: new Date(), ...data };
        db.sources.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => Object.assign(db.sources.find((s) => s.id === where.id)!, data),
      updateMany: async ({ where, data }: Row) => db.sources.filter((s) => matchSource(s, where)).forEach((s) => Object.assign(s, data)),
    },
    user: { findMany: async () => db.users },
    teamAlias: { findMany: async () => db.aliases },
    profile: {
      findMany: async () => db.profiles,
      findUnique: async () => null,
      // ADR 0048: an unknown sheet profile becomes an unassigned profile.
      create: async ({ data }: any) => {
        const row = { id: `prof-new-${db.profiles.length + 1}`, isActive: true, salesTeamId: null, ...data };
        db.profiles.push(row);
        return { id: row.id, name: row.name };
      },
    },
    profileName: {
      findMany: async () =>
        db.profiles.map((p: any) => ({
          key: p.name.trim().replace(/\s+/g, ' ').toLowerCase(),
          profileId: p.id,
          profile: { name: p.name, isActive: p.isActive ?? true },
        })),
      findUnique: async () => null,
    },
    $executeRawUnsafe: async () => 0,
    membership: { findMany: async () => [] },
    projectAssignee: { findMany: async () => [], deleteMany: async () => undefined },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
    project: {
      findMany: async ({ where }: Row) =>
        db.projects.filter((p) => (where.projectKey ? where.projectKey.in.includes(p.projectKey) : where.orderNumber.in.includes(p.orderNumber))),
      findFirst: async ({ where }: Row) => db.projects.find((p) => p.orderNumber === where.orderNumber) ?? null,
      // ADR 0043: the new-project notice looks the project up; notices are not under test here.
      findUnique: async () => null,
      create: async ({ data }: Row) => {
        counters.projectWrites++;
        const row = { id: id(), notInSheetAt: null, ...data };
        db.projects.push(row);
        return { id: row.id };
      },
      update: async ({ where, data }: Row) => {
        counters.projectWrites++;
        Object.assign(db.projects.find((p) => p.id === where.id)!, data);
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = db.projects.filter((p) =>
          where.projectKey?.in
            ? where.projectKey.in.includes(p.projectKey) && p.notInSheetAt !== null
            : p.sourceId === where.sourceId && p.notInSheetAt === null && !where.projectKey.notIn.includes(p.projectKey),
        );
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      },
    },
    workEvent: { create: async ({ data }: Row) => data },
    syncRun: { create: async ({ data }: Row) => data },
    syncIssue: {
      upsert: async ({ where, create, update }: Row) => {
        const k = where.sourceId_sheetRow_reason;
        const found = db.issues.find((i) => i.sourceId === k.sourceId && i.sheetRow === k.sheetRow && i.reason === k.reason);
        if (found) Object.assign(found, update);
        else db.issues.push({ id: id(), ...create });
      },
      findMany: async ({ where }: Row) => db.issues.filter((i) => i.sourceId === where.sourceId && i.resolvedAt === null),
      updateMany: async ({ where, data }: Row) => {
        db.issues.filter((i) => where.id.in.includes(i.id)).forEach((i) => Object.assign(i, data));
      },
    },
  };
  return { db, fake, counters };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/realtime', () => ({ broadcast: vi.fn(async () => undefined) }));
vi.mock('../../src/modules/Issue/issue.link', () => ({ linkIssues: vi.fn(async () => 0) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: vi.fn(async () => undefined) }));
vi.mock('../../src/modules/Notification/notification.service', () => ({
  notifyNow: vi.fn(async () => undefined),
  notify: vi.fn(async () => ({ publish: async () => undefined })),
}));
vi.mock('../../src/lib/google/readTab', () => ({ readSheetTab: vi.fn(async () => []) }));
vi.mock('../../src/authz/rules', async (orig) => ({ ...(await orig<object>()), canRegisterSheetTab: () => true }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { runKamSync, runOlderSync } from '../../src/modules/Sync/kam.sync';
import { registerOlderSheetSource, syncOlderSheetSource } from '../../src/modules/SheetSource/sheetSource.service';
import type { Actor, OrgTree } from '../../src/authz/types';

const HEADER = ['Order Number', 'E. ID', 'Employee Name', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Delivered Amount', 'Deli_Last_Time'];
// ADR 0035: each order here is its own client, so each row is its own project key.
const row = (order: string, status = 'WIP') => [order, 'E100', 'Sam', 'FSD Team 4 | Rifat', status, '26/10/2026', 'app_oreo', `client_${order}`, '$120.00', '30/10/2026 18:00'];

let tabs: Record<string, string[][]> = {};
const readTab = async (_sheet: string, tab: string) => tabs[tab] ?? [];
const NOW = new Date('2026-11-26T10:00:00.000Z');
const deps = { readTab, now: () => NOW };
const actor = { id: 'u-head' } as Actor;
const tree = new Map() as unknown as OrgTree;

beforeEach(() => {
  invalidateOrgTree();
  counters.projectWrites = 0;
  db.audits = [];
  db.issues = [];
  db.projects = [];
  db.sources = [
    { id: 'src-nov', month: new Date('2026-11-01T00:00:00Z'), spreadsheetId: 'sheet-id', tabName: 'Nov', isCurrent: true, lastError: null, lastSyncAt: null },
    { id: 'src-oct', month: new Date('2026-10-01T00:00:00Z'), spreadsheetId: 'sheet-id', tabName: 'Oct', isCurrent: false, lastError: null, lastSyncAt: null },
  ];
  db.users = [{ id: 'u-sales', employeeId: 'E100' }];
  db.tree = [
    { id: 'sl-fsd', type: 'SERVICE_LINE', departmentKind: null, parentId: null, isActive: true },
    { id: 'team-4', type: 'TEAM', departmentKind: null, parentId: 'sl-fsd', isActive: true },
  ];
  db.aliases = [{ text: 'fsd team 4 | rifat', teamId: 'team-4' }];
  db.profiles = [{ id: 'prof-1', name: 'app_oreo' }];
  tabs = { Nov: [HEADER, row('NOV-1')], Oct: [HEADER, row('OCT-1'), row('OCT-2')] };
});

describe('older sheet tabs', () => {
  it('registers an older tab without changing the current one, and refuses the current or a later month', async () => {
    const row = await registerOlderSheetSource(actor, tree, { month: '2026-09', tabName: 'Sep' });
    expect(row).toMatchObject({ tabName: 'Sep', isCurrent: false, spreadsheetId: 'sheet-id' });
    expect(db.sources.filter((s) => s.isCurrent).map((s) => s.id)).toEqual(['src-nov']);
    await expect(registerOlderSheetSource(actor, tree, { month: '2026-11', tabName: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(registerOlderSheetSource(actor, tree, { month: '2026-10', tabName: 'x' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('adds the older orders with the same mapping and leaves the current tab alone', async () => {
    await runKamSync(deps);
    const out = await runOlderSync('src-oct', deps);
    expect(out).toMatchObject({ status: 'done', created: 2 });
    expect(db.projects.map((p) => p.orderNumber).sort()).toEqual(['NOV-1', 'OCT-1', 'OCT-2']);
    expect(db.projects.find((p) => p.orderNumber === 'OCT-1')).toMatchObject({ sourceId: 'src-oct', teamId: 'team-4', serviceLineId: 'sl-fsd', profileId: 'prof-1', notInSheetAt: null });
    expect(db.sources.filter((s) => s.isCurrent).map((s) => s.id)).toEqual(['src-nov']);
    expect(db.sources.find((s) => s.id === 'src-oct')!.lastSyncAt).toEqual(NOW);
    expect(db.sources.find((s) => s.id === 'src-nov')!.lastSyncAt).toEqual(NOW);
  });

  it('a repeat sync adds and writes nothing', async () => {
    await runOlderSync('src-oct', deps);
    counters.projectWrites = 0;
    const again = await runOlderSync('src-oct', deps);
    expect(again).toMatchObject({ status: 'done', created: 0, filled: 0 });
    expect(counters.projectWrites).toBe(0);
    expect(db.projects).toHaveLength(2);
  });

  it('never marks keys from another tab as missing, and does not take over or re-status a key the current tab owns', async () => {
    await runKamSync(deps);
    // The older tab lists an order that also sits in the current tab, with another status.
    tabs.Oct = [HEADER, row('OCT-1'), row('NOV-1', 'DELIVERED')];
    await runOlderSync('src-oct', deps);
    const nov = db.projects.find((p) => p.orderNumber === 'NOV-1')!;
    expect(nov).toMatchObject({ sourceId: 'src-nov', status: 'WIP', notInSheetAt: null });
    expect(db.projects).toHaveLength(2);
    // Orders of the older tab are marked missing only when they vanish from that tab.
    tabs.Oct = [HEADER, row('NOV-1')];
    await runOlderSync('src-oct', deps);
    expect(db.projects.find((p) => p.orderNumber === 'NOV-1')!.notInSheetAt).toBeNull();
    expect(db.projects.find((p) => p.orderNumber === 'OCT-1')!.notInSheetAt).toEqual(NOW);
  });

  it('syncs through the service, refuses the current tab and reports a read failure', async () => {
    expect(await syncOlderSheetSource(actor, tree, 'src-oct', deps)).toEqual({ written: 2, unchanged: 0, issues: 0 });
    await expect(syncOlderSheetSource(actor, tree, 'src-nov', deps)).rejects.toMatchObject({ statusCode: 409 });
    await expect(syncOlderSheetSource(actor, tree, 'missing', deps)).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      syncOlderSheetSource(actor, tree, 'src-oct', {
        readTab: async () => {
          throw new Error('Tab not found');
        },
      }),
    ).rejects.toMatchObject({ statusCode: 502, message: 'Tab not found' });
  });
});
