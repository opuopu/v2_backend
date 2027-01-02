// T-160 / ADR 0033: a status change from the KAM sheet leaves a note in the project's My Work history.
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
    events: [] as Row[],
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
    order: { count: async () => 0 },
    workEvent: { create: async ({ data }: Row) => { db.events.push(data); return data; } },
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
vi.mock('../../src/lib/google/readTab', () => ({ readSheetTab: vi.fn(async () => []), sheetCells: undefined }));
vi.mock('../../src/authz/rules', async (orig) => ({ ...(await orig<object>()), canRegisterSheetTab: () => true }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { runKamSync, runOlderSync } from '../../src/modules/Sync/kam.sync';

const HEADER = ['Order Number', 'E. ID', 'Employee Name', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Delivered Amount', 'Deli_Last_Time'];
const row = (order: string, status = 'WIP') => [order, 'E100', 'Sam', 'FSD Team 4 | Rifat', status, '26/10/2026', 'app_oreo', 'client_1', '$120.00', '30/10/2026 18:00'];

const NOW = new Date('2026-11-26T10:00:00.000Z');

beforeEach(() => {
  invalidateOrgTree();
  db.events = [];
  db.issues = [];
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
  db.projects = [
    {
      id: 'p-1', orderNumber: 'OCT-1', projectKey: 'client_1|app_oreo', name: 'client_1 | app_oreo | $ —', clientUserId: 'client_1', profileName: 'app_oreo',
      rowHash: 'old', teamId: 'team-4', serviceLineId: 'sl-fsd', deliveredBy: 'FSD Team 4 | Rifat', sourceId: 'src-nov', sheetRow: 2, notInSheetAt: null, status: 'WIP',
    },
  ];
});

describe('KAM status note', () => {
  it('writes a note and bumps the activity time when the current tab changes the status', async () => {
    const out = await runKamSync({ readTab: async () => [HEADER, row('OCT-1', 'Maintenance')], now: () => NOW });
    expect(out.status).toBe('done');
    expect(db.events).toEqual([{ projectId: 'p-1', type: 'KAM_STATUS', meta: { from: 'WIP', to: 'MAINTENANCE' }, createdAt: NOW }]);
    expect(db.projects[0]).toMatchObject({ status: 'MAINTENANCE', workActivityAt: NOW });
  });

  it('writes nothing when the status stays the same', async () => {
    await runKamSync({ readTab: async () => [HEADER, row('OCT-1', 'WIP')], now: () => NOW });
    expect(db.events).toEqual([]);
  });

  it('an older tab never changes the status (ADR 0035: status follows the current tab)', async () => {
    await runOlderSync('src-oct', { readTab: async () => [HEADER, row('OCT-9', 'Maintenance')], now: () => NOW });
    expect(db.events).toEqual([]);
    expect(db.projects[0].status).toBe('WIP');
  });
});
