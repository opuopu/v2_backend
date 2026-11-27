import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, notifyNow, notify, broadcast, counters, linkIssues } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    source: null as Row | null,
    users: [] as Row[],
    aliases: [] as Row[],
    profiles: [] as Row[],
    projects: [] as Row[],
    issues: [] as Row[],
    members: [] as Row[],
    tree: [] as Row[],
    assignees: [] as Row[],
    audits: [] as Row[],
  };
  const counters = { projectWrites: 0 };
  let seq = 0;
  const id = () => `92000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const notifyNow = vi.fn(async () => undefined);
  const broadcast = vi.fn(async () => undefined);
  const linkIssues = vi.fn(async () => 0);
  const notify = vi.fn(async (_tx: unknown, _to: string[], _type: string, _payload: unknown) => ({
    publish: async () => undefined,
  }));
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    orgUnit: { findMany: async () => db.tree },
    sheetSource: {
      findFirst: async () => db.source,
      update: async ({ data }: Row) => Object.assign(db.source!, data),
    },
    user: { findMany: async () => db.users },
    teamAlias: { findMany: async () => db.aliases },
    profile: { findMany: async () => db.profiles },
    membership: {
      findMany: async ({ where }: Row) =>
        db.members.filter(
          (m) => where.unitId.in.includes(m.unitId) && (!where.position || where.position.in.includes(m.position)),
        ),
    },
    projectAssignee: {
      findMany: async ({ where }: Row) => db.assignees.filter((a) => a.projectId === where.projectId),
      deleteMany: async ({ where }: Row) => {
        db.assignees = db.assignees.filter((a) => a.projectId !== where.projectId);
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
    project: {
      findMany: async ({ where }: Row) => db.projects.filter((p) => where.orderNumber.in.includes(p.orderNumber)),
      create: async ({ data }: Row) => {
        counters.projectWrites++;
        db.projects.push({ id: id(), ...data });
      },
      update: async ({ where, data }: Row) => {
        counters.projectWrites++;
        Object.assign(db.projects.find((p) => p.id === where.id)!, data);
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = db.projects.filter((p) => {
          if (where.orderNumber?.in) return where.orderNumber.in.includes(p.orderNumber);
          return (
            p.sourceId === where.sourceId &&
            p.notInSheetAt === null &&
            !where.orderNumber.notIn.includes(p.orderNumber)
          );
        });
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      },
    },
    syncIssue: {
      upsert: async ({ where, create, update }: Row) => {
        const k = where.sourceId_sheetRow_reason;
        const found = db.issues.find((i) => i.sheetRow === k.sheetRow && i.reason === k.reason);
        if (found) Object.assign(found, update);
        else db.issues.push({ id: id(), ...create });
      },
      findMany: async () => db.issues.filter((i) => i.resolvedAt === null),
      updateMany: async ({ where, data }: Row) => {
        db.issues.filter((i) => where.id.in.includes(i.id)).forEach((i) => Object.assign(i, data));
      },
    },
  };
  return { db, fake, notifyNow, notify, broadcast, counters, linkIssues };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/realtime', () => ({ broadcast }));
vi.mock('../../src/modules/Issue/issue.link', () => ({ linkIssues }));
vi.mock('../../src/modules/Notification/notification.service', () => ({ notifyNow, notify }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { runKamSync } from '../../src/modules/Sync/kam.sync';

const HEADER = [
  'Order Number',
  'E. ID',
  'Employee Name',
  'Delivered By',
  'Order status',
  'Incoming Date',
  'Profile Name',
  'Client User ID',
  'Delivered Amount',
  'Deli_Last_Time',
];
const row = (o: Partial<Record<string, string>> = {}) => [
  o.order ?? 'ORD-1',
  o.eid ?? 'E100',
  'Sam',
  o.team ?? 'FSD Team 4 | Rifat',
  o.status ?? 'WIP',
  o.date ?? '26/11/2026',
  o.profile ?? 'app_oreo',
  o.client ?? 'client_1',
  o.amount ?? '$120.00',
  o.deadline ?? '30/11/2026 18:00',
];

let tab: string[][] = [];
let tabError: Error | null = null;
const readTab = async () => {
  if (tabError) throw tabError;
  return tab;
};
const NOW = new Date('2026-11-26T10:00:00.000Z');
const sync = () => runKamSync({ readTab, now: () => NOW });

beforeEach(() => {
  invalidateOrgTree();
  counters.projectWrites = 0;
  notifyNow.mockClear();
  notify.mockClear();
  linkIssues.mockClear();
  db.assignees = [];
  db.audits = [];
  broadcast.mockClear();
  db.source = { id: 'src-1', spreadsheetId: 'sheet', tabName: 'Nov', isCurrent: true, lastError: null, lastSyncAt: null };
  db.users = [
    { id: 'u-sales', employeeId: 'E100' },
    { id: 'u-admin', employeeId: 'E1' },
  ];
  db.tree = [
    { id: 'sl-fsd', type: 'SERVICE_LINE', departmentKind: null, parentId: null, isActive: true },
    { id: 'team-4', type: 'TEAM', departmentKind: null, parentId: 'sl-fsd', isActive: true },
    { id: 'team-5', type: 'TEAM', departmentKind: null, parentId: 'sl-fsd', isActive: true },
  ];
  db.aliases = [{ text: 'fsd team 4 | rifat', teamId: 'team-4' }];
  db.profiles = [{ id: 'prof-1', name: 'app_oreo' }];
  db.projects = [];
  db.issues = [];
  db.members = [
    { userId: 'u-lead', unitId: 'team-4', position: 'HEAD' },
    { userId: 'u-mgr', unitId: 'sl-fsd', position: 'HEAD' },
    { userId: 'u-lead5', unitId: 'team-5', position: 'HEAD' },
    { userId: 'u-co5', unitId: 'team-5', position: 'DEPUTY' },
    { userId: 'u-dev5', unitId: 'team-5', position: 'MEMBER' },
  ];
  tab = [HEADER, row()];
  tabError = null;
});

describe('kam sync', () => {
  it('does nothing without a current source', async () => {
    db.source = null;
    expect(await sync()).toEqual({ status: 'no-source' });
  });

  it('creates a project with the team, service line, cents, UTC deadline and profile link', async () => {
    const out = await sync();
    expect(out).toMatchObject({ status: 'done', written: 1, issues: 0 });
    expect(db.projects).toHaveLength(1);
    expect(db.projects[0]).toMatchObject({
      orderNumber: 'ORD-1',
      salesPersonId: 'u-sales',
      teamId: 'team-4',
      serviceLineId: 'sl-fsd',
      status: 'WIP',
      valueCents: 12000n,
      profileId: 'prof-1',
      sourceId: 'src-1',
      sheetRow: 2,
      notInSheetAt: null,
    });
    expect(db.projects[0].deadlineAt.toISOString()).toBe('2026-11-30T12:00:00.000Z');
    expect(db.source!.lastSyncAt).toEqual(NOW);
  });

  it('writes nothing for an unchanged row and updates only a changed one', async () => {
    tab = [HEADER, row(), row({ order: 'ORD-2', eid: 'E100' })];
    await sync();
    counters.projectWrites = 0;
    await sync();
    expect(counters.projectWrites).toBe(0);

    tab = [HEADER, row({ status: 'Delivered' }), row({ order: 'ORD-2' })];
    const out = await sync();
    expect(out).toMatchObject({ written: 1, unchanged: 1 });
    expect(db.projects.find((p) => p.orderNumber === 'ORD-1')!.status).toBe('DELIVERED');
  });

  it('marks a row that left the tab as Not in sheet, keeps it, and clears the mark when it returns', async () => {
    tab = [HEADER, row(), row({ order: 'ORD-2' })];
    await sync();
    tab = [HEADER, row()];
    await sync();
    expect(db.projects).toHaveLength(2);
    expect(db.projects.find((p) => p.orderNumber === 'ORD-2')!.notInSheetAt).toEqual(NOW);
    expect(db.projects.find((p) => p.orderNumber === 'ORD-1')!.notInSheetAt).toBeNull();

    tab = [HEADER, row(), row({ order: 'ORD-2' })];
    await sync();
    expect(db.projects.find((p) => p.orderNumber === 'ORD-2')!.notInSheetAt).toBeNull();
  });

  it('sends bad rows to Sync issues with the reason and imports nothing for them', async () => {
    tab = [
      HEADER,
      row({ order: 'A' }),
      row({ order: 'A', status: 'Delivered' }),
      row({ order: 'B', team: 'Ghost Team' }),
      row({ order: 'C', eid: 'E999' }),
      row({ order: 'D', client: '' }),
      row({ order: 'E', status: 'Done' }),
      row({ order: 'F', amount: 'lots' }),
      new Array(10).fill(''),
    ];
    const out = await sync();
    expect(out).toMatchObject({ written: 1, issues: 6 });
    expect(db.projects.map((p) => p.orderNumber)).toEqual(['A']);
    expect(db.projects[0].status).toBe('WIP');
    const reasons = Object.fromEntries(db.issues.map((i) => [i.orderNumber, i.reason]));
    expect(reasons).toEqual({
      A: 'DUPLICATE_ORDER_NUMBER',
      B: 'UNKNOWN_TEAM',
      C: 'UNKNOWN_EMPLOYEE',
      D: 'MISSING_REQUIRED_VALUE',
      E: 'BAD_VALUE',
      F: 'BAD_VALUE',
    });
    expect(db.issues.find((i) => i.orderNumber === 'B')!.detail).toBe('Ghost Team');
  });

  it('imports waiting rows once the team is mapped and resolves their issues', async () => {
    tab = [HEADER, row({ order: 'B', team: 'Ghost Team' })];
    await sync();
    expect(db.projects).toHaveLength(0);
    db.aliases.push({ text: 'ghost team', teamId: 'team-5' });
    await sync();
    expect(db.projects).toHaveLength(1);
    expect(db.issues.every((i) => i.resolvedAt !== null)).toBe(true);
  });

  it('keeps a Not in sheet project untouched when its row only fails validation', async () => {
    await sync();
    tab = [HEADER, row({ eid: 'E999' })];
    await sync();
    expect(db.projects[0].notInSheetAt).toBeNull();
    expect(db.issues[0].reason).toBe('UNKNOWN_EMPLOYEE');
  });

  it('stops on a missing required header, keeps the data, and tells Super Admin once', async () => {
    await sync();
    tab = [HEADER.filter((h) => h !== 'Delivered By'), ['x']];
    const first = await sync();
    expect(first).toMatchObject({ status: 'failed' });
    expect(db.projects).toHaveLength(1);
    expect(db.source!.lastError).toContain('Delivered By');
    expect(notifyNow).toHaveBeenCalledTimes(1);
    expect((notifyNow.mock.calls[0] as any[])[1]).toBe('SYNC_ERROR');
    await sync();
    expect(notifyNow).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good data when the sheet cannot be read, then clears the error on success', async () => {
    await sync();
    tabError = new Error('The sheet or tab cannot be read (403)');
    expect(await sync()).toMatchObject({ status: 'failed' });
    expect(db.projects).toHaveLength(1);
    expect(db.source!.lastError).toContain('403');
    tabError = null;
    await sync();
    expect(db.source!.lastError).toBeNull();
  });

  it('moves a project to the new month source and reports a team change', async () => {
    await sync();
    db.source = { ...db.source!, id: 'src-2', tabName: 'Dec' };
    db.aliases.push({ text: 'fsd team 5', teamId: 'team-5' });
    tab = [HEADER, row({ team: 'FSD Team 5' })];
    const out = await sync();
    expect(db.projects).toHaveLength(1);
    expect(db.projects[0]).toMatchObject({ sourceId: 'src-2', teamId: 'team-5' });
    expect(out).toMatchObject({ teamChanges: [{ fromTeamId: 'team-4', toTeamId: 'team-5' }] });
  });

  it('publishes one event per changed team to its members and its service line members', async () => {
    await sync();
    expect(broadcast).toHaveBeenCalledTimes(1);
    const [users, event] = broadcast.mock.calls[0] as any[];
    expect(users.sort()).toEqual(['u-lead', 'u-mgr']);
    expect(event).toEqual({ type: 'projects_changed', teamId: 'team-4' });
    broadcast.mockClear();
    await sync();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('ends the old assignments when the sheet moves a project to another team, and tells the new Leader and Co-leader', async () => {
    await sync();
    const projectId = db.projects[0].id;
    db.assignees = [
      { id: 'a-1', projectId, userId: 'u-dev4' },
      { id: 'a-2', projectId, userId: 'u-dev4b' },
    ];
    db.aliases.push({ text: 'fsd team 5', teamId: 'team-5' });
    tab = [HEADER, row({ team: 'FSD Team 5' })];
    await sync();

    expect(db.assignees).toHaveLength(0);
    expect(db.audits).toHaveLength(2);
    expect(db.audits[0]).toMatchObject({ entity: 'PROJECT_ASSIGNEE', action: 'DELETE', actorId: null });
    const call = notify.mock.calls.find((c) => c[2] === 'PROJECT_TEAM_CHANGED')!;
    expect([...call[1]].sort()).toEqual(['u-co5', 'u-lead5']);
    expect(call[3]).toMatchObject({ orderNumber: 'ORD-1', fromTeamId: 'team-4', toTeamId: 'team-5' });
  });

  it('keeps assignments when only other fields change', async () => {
    await sync();
    const projectId = db.projects[0].id;
    db.assignees = [{ id: 'a-1', projectId, userId: 'u-dev4' }];
    tab = [HEADER, row({ status: 'Delivered' })];
    await sync();
    expect(db.assignees).toHaveLength(1);
    expect(notify.mock.calls.filter((c) => c[2] === 'PROJECT_TEAM_CHANGED')).toHaveLength(0);
  });

  it('links waiting issues after a good run, and a failure there does not fail the sync', async () => {
    await sync();
    expect(linkIssues).toHaveBeenCalledTimes(1);
    linkIssues.mockRejectedValueOnce(new Error('boom'));
    expect(await sync()).toMatchObject({ status: 'done' });
  });

  it('does not link issues when the run stopped', async () => {
    tabError = new Error('down');
    await sync();
    expect(linkIssues).not.toHaveBeenCalled();
  });

  it('skips filler rows that only hold formula amounts, but still reports a real row that lost its order number', async () => {
    const filler = new Array(10).fill('');
    filler[8] = '$0.00';
    const orphan = row({ order: '' });
    tab = [HEADER, row(), filler, filler, orphan];
    const out = await sync();
    expect(out).toMatchObject({ written: 1, issues: 1 });
    expect(db.issues).toHaveLength(1);
    expect(db.issues[0]).toMatchObject({ reason: 'MISSING_REQUIRED_VALUE', detail: 'Order Number' });
  });
});
