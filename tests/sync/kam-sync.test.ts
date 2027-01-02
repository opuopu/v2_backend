import { beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0035: the KAM sync matches rows by Client User ID + Profile, fills blanks only and never moves a team.

const { db, fake, notifyNow, notify, broadcast, counters, linkIssues, groupSync, pushNotice } = vi.hoisted(() => {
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
    events: [] as Row[],
    runs: [] as Row[],
    // T-281: who turned "Play sound for every notification" on.
    leadSound: [] as string[],
  };
  const counters = { projectWrites: 0 };
  let seq = 0;
  const id = () => `92000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const notifyNow = vi.fn(async () => undefined);
  const broadcast = vi.fn(async () => undefined);
  const linkIssues = vi.fn(async () => 0);
  const groupSync = vi.fn(async (_id: string) => undefined);
  const pushNotice = vi.fn(async (_ids: string[], _n: Record<string, unknown>) => undefined);
  const notify = vi.fn(async (_tx: unknown, _to: string[], _type: string, _payload: unknown, _opts?: unknown) => ({
    publish: async () => undefined,
  }));
  const memberMatch = (m: Row, w: Row) =>
    (typeof w.unitId === 'string' ? m.unitId === w.unitId : w.unitId.in.includes(m.unitId)) &&
    (!w.position || w.position.in.includes(m.position));
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    $executeRaw: async () => 0,
    // ADR 0142: no project here has an extra Operation team.
    projectExtraTeam: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
    orgUnit: {
      findMany: async () => db.tree,
      findUnique: async ({ where }: Row) => db.tree.find((n) => n.id === where.id) ?? null,
    },
    sheetSource: {
      findFirst: async () => db.source,
      update: async ({ data }: Row) => Object.assign(db.source!, data),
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
    // ADR 0127: a profile made by the sync writes an audit row.
    auditLog: { create: async () => ({ id: 'audit-1' }) },
    // ADR 0158: these projects have no orders in the fake.
    order: { findMany: async () => [], count: async () => 0, findUnique: async () => null, update: async () => ({}) },
    appSetting: { findMany: async () => db.leadSound.map((u) => ({ key: `notify.leadSoundAll.${u}`, value: true })) },
    // T-298: the team summary also reads the Lead's away backup; none here.
    leadBackup: { findMany: async () => [] },
    membership: {
      findMany: async ({ where }: Row) =>
        db.members.filter((m) => (where.OR ? where.OR.some((w: Row) => memberMatch(m, w)) : memberMatch(m, where))),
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
        const hit = db.projects.filter((p) => {
          if (where.projectKey?.in) return where.projectKey.in.includes(p.projectKey) && p.notInSheetAt !== null;
          return p.sourceId === where.sourceId && p.notInSheetAt === null && !where.projectKey.notIn.includes(p.projectKey);
        });
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      },
    },
    workEvent: {
      create: async ({ data }: Row) => {
        db.events.push(data);
        return data;
      },
    },
    syncRun: {
      create: async ({ data }: Row) => {
        db.runs.push(data);
        return data;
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
  return { db, fake, notifyNow, notify, broadcast, counters, linkIssues, groupSync, pushNotice };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/realtime', () => ({ broadcast }));
vi.mock('../../src/modules/Issue/issue.link', () => ({ linkIssues }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: groupSync }));
vi.mock('../../src/modules/Notification/notification.service', () => ({ notifyNow, notify }));
// ADR 0043: new-project notices go through workNotice; here it is the team's side people and the fake notify.
vi.mock('../../src/modules/Push/push.deliver', () => ({ pushNotice }));
vi.mock('../../src/modules/Work/work.notify', async (importOriginal) => {
  const { sidePeopleIds } = await import('../../src/modules/Work/work.access');
  // ADR 0046: the per-team summary is the real one (fake notify, fake push).
  const real = await importOriginal<typeof import('../../src/modules/Work/work.notify')>();
  return {
    BULK_NOTICE_OVER: real.BULK_NOTICE_OVER,
    teamSummaryNotice: real.teamSummaryNotice,
    projectNotice: async (tx: never, tree: never, projectId: string, n: { type: string; extra: { toTeamId: string } }) =>
      notify(tx, await sidePeopleIds(tx, tree, n.extra.toTeamId), n.type, { projectId, ...n.extra }),
  };
});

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
  'Total Project Value',
  'Category',
];
// Each order is its own client unless a test says otherwise, so each row is its own project key.
const row = (o: Partial<Record<string, string>> = {}) => {
  const order = o.order ?? 'ORD-1';
  return [
    order,
    o.eid ?? 'E100',
    'Sam',
    o.team ?? 'FSD Team 4 | Rifat',
    o.status ?? 'WIP',
    o.date ?? '26/11/2026',
    o.profile ?? 'app_oreo',
    o.client ?? `client_${order}`,
    o.amount ?? '$120.00',
    o.deadline ?? '30/11/2026 18:00',
    o.total ?? '$5,000.00',
    o.category ?? '',
  ];
};

let tab: string[][] = [];
let tabError: Error | null = null;
const readTab = async () => {
  if (tabError) throw tabError;
  return tab;
};
const NOW = new Date('2026-11-26T10:00:00.000Z');
const sync = () => runKamSync({ readTab, now: () => NOW });
const byClient = (c: string) => db.projects.find((p) => p.clientUserId === c)!;

beforeEach(() => {
  invalidateOrgTree();
  counters.projectWrites = 0;
  notifyNow.mockClear();
  notify.mockClear();
  pushNotice.mockClear();
  linkIssues.mockClear();
  groupSync.mockClear();
  broadcast.mockClear();
  db.assignees = [];
  db.events = [];
  db.runs = [];
  db.source = { id: 'src-1', spreadsheetId: 'sheet', tabName: 'Nov', isCurrent: true, lastError: null, lastSyncAt: null };
  db.users = [
    { id: 'u-sales', employeeId: 'E100' },
    { id: 'u-admin', employeeId: 'E1' },
  ];
  db.tree = [
    { id: 'ops', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
    { id: 'sl-fsd', type: 'SERVICE_LINE', departmentKind: null, parentId: 'ops', isActive: true },
    { id: 'team-4', type: 'TEAM', departmentKind: null, parentId: 'sl-fsd', isActive: true, name: 'Team Four' },
    { id: 'team-5', type: 'TEAM', departmentKind: null, parentId: 'sl-fsd', isActive: true, name: 'Team Five' },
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
  db.leadSound = [];
  tab = [HEADER, row()];
  tabError = null;
});

describe('kam sync', () => {
  it('does nothing without a current source', async () => {
    db.source = null;
    expect(await sync()).toEqual({ status: 'no-source' });
  });

  it('creates a project with the key, name, team, service line, cents, UTC deadline and profile link, and logs the run', async () => {
    const out = await sync();
    expect(out).toMatchObject({ status: 'done', ok: true, created: 1, filled: 0, rowsRead: 1, errors: 0 });
    expect(db.projects).toHaveLength(1);
    expect(db.projects[0]).toMatchObject({
      orderNumber: 'ORD-1',
      projectKey: 'client_ord-1|app_oreo',
      name: 'client_ORD-1 | app_oreo | $5,000',
      totalValueCents: 500000n,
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
    expect(db.runs).toEqual([expect.objectContaining({ trigger: 'SCHEDULE', ok: true, created: 1, rowsRead: 1 })]);
    // ADR 0043: a new project with a team tells that team's side.
    const call = notify.mock.calls.find((c) => c[2] === 'PROJECT_TEAM_CHANGED')!;
    expect([...call[1]].sort()).toEqual(['u-lead', 'u-mgr']);
    expect(call[3]).toMatchObject({ projectId: db.projects[0].id, toTeamId: 'team-4', message: `New project assigned: ${db.projects[0].name}` });
  });

  it('makes one project per Client User ID + Profile; the first row gives the Order Number', async () => {
    tab = [HEADER, row({ order: 'A-1', client: 'Bob' }), row({ order: 'A-2', client: ' bob ' }), row({ order: 'A-3', client: 'Bob', profile: 'other' })];
    expect(await sync()).toMatchObject({ created: 2, rowsRead: 3 });
    expect(db.projects.map((p) => [p.projectKey, p.orderNumber])).toEqual([
      ['bob|app_oreo', 'A-1'],
      ['bob|other', 'A-3'],
    ]);
  });

  it('writes nothing for an unchanged key, and the status follows the latest Incoming Date', async () => {
    tab = [HEADER, row(), row({ order: 'ORD-2' })];
    await sync();
    counters.projectWrites = 0;
    expect(await sync()).toMatchObject({ created: 0, filled: 0 });
    expect(counters.projectWrites).toBe(0);

    tab = [HEADER, row({ order: 'X', client: 'client_ORD-1', status: 'Delivered', date: '28/11/2026' }), row({ client: 'client_ORD-1', status: 'WIP', date: '20/11/2026' }), row({ order: 'ORD-2' })];
    expect(await sync()).toMatchObject({ created: 0, filled: 1 });
    expect(byClient('client_ORD-1').status).toBe('DELIVERED');
    expect(db.events).toEqual([expect.objectContaining({ type: 'KAM_STATUS', meta: { from: 'WIP', to: 'DELIVERED' } })]);
  });

  it('marks a key that left the tab as Not in sheet, keeps it, and clears the mark when it returns', async () => {
    tab = [HEADER, row(), row({ order: 'ORD-2' })];
    await sync();
    tab = [HEADER, row()];
    await sync();
    expect(db.projects).toHaveLength(2);
    expect(byClient('client_ORD-2').notInSheetAt).toEqual(NOW);
    expect(byClient('client_ORD-1').notInSheetAt).toBeNull();

    tab = [HEADER, row(), row({ order: 'ORD-2' })];
    await sync();
    expect(byClient('client_ORD-2').notInSheetAt).toBeNull();
  });

  it('flags bad rows; only a missing key part stops the row', async () => {
    tab = [
      HEADER,
      row({ order: 'B', team: 'Ghost Team' }),
      row({ order: 'C', eid: 'E999' }),
      row({ order: 'D', client: '' }),
      row({ order: 'E', status: 'Done' }),
      row({ order: 'F', amount: 'lots' }),
      new Array(12).fill(''),
    ];
    const out = await sync();
    expect(out).toMatchObject({ created: 4, errors: 4 });
    expect(db.projects.map((p) => p.orderNumber)).toEqual(['B', 'C', 'E', 'F']);
    const reasons = Object.fromEntries(db.issues.map((i) => [i.orderNumber, i.reason]));
    expect(reasons).toEqual({ B: 'UNKNOWN_TEAM', D: 'MISSING_REQUIRED_VALUE', E: 'BAD_VALUE', F: 'BAD_AMOUNT' });
    expect(db.issues.find((i) => i.orderNumber === 'B')!.detail).toBe('Ghost Team');
    expect(db.issues.find((i) => i.orderNumber === 'D')!.detail).toBe('Client User ID');
    // The row's owner (E.ID cell) is kept with the raw cells so the Sheet problems tab can name them.
    expect(db.issues.find((i) => i.orderNumber === 'B')!.rawRow).toMatchObject({ employeeId: 'E100' });
    // An unknown team still creates the project, with no team.
    expect(byClient('client_B')).toMatchObject({ teamId: null, serviceLineId: null, deliveredBy: 'Ghost Team' });
  });

  it('fills the team once it is mapped: note, notice to the team, chat group; the issue resolves', async () => {
    tab = [HEADER, row({ order: 'B', team: 'Ghost Team' })];
    await sync();
    const p = byClient('client_B');
    expect(p.teamId).toBeNull();
    db.aliases.push({ text: 'ghost team', teamId: 'team-5' });
    groupSync.mockClear();
    expect(await sync()).toMatchObject({ created: 0, filled: 1 });
    expect(p).toMatchObject({ teamId: 'team-5', serviceLineId: 'sl-fsd', deliveredBy: 'Ghost Team', workActivityAt: NOW });
    expect(db.events).toEqual([expect.objectContaining({ projectId: p.id, type: 'TEAM_ASSIGNED', meta: { teamId: 'team-5', teamName: 'Team Five' } })]);
    const call = notify.mock.calls.find((c) => c[2] === 'PROJECT_TEAM_CHANGED')!;
    expect([...call[1]].sort()).toEqual(['u-co5', 'u-dev5', 'u-lead5', 'u-mgr']);
    expect(call[3]).toMatchObject({ projectId: p.id, toTeamId: 'team-5', message: `New project assigned: ${p.name}` });
    expect(groupSync).toHaveBeenCalledWith(p.id);
    expect(db.issues.every((i) => i.resolvedAt !== null)).toBe(true);
  });

  it('never moves a project to another team and keeps its assignments', async () => {
    await sync();
    notify.mockClear();
    const p = db.projects[0];
    db.aliases.push({ text: 'fsd team 5', teamId: 'team-5' });
    tab = [HEADER, row({ team: 'FSD Team 5' })];
    expect(await sync()).toMatchObject({ created: 0, filled: 0 });
    expect(p).toMatchObject({ teamId: 'team-4', deliveredBy: 'FSD Team 4 | Rifat' });
    expect(notify.mock.calls.filter((c) => c[2] === 'PROJECT_TEAM_CHANGED')).toHaveLength(0);
    expect(db.events).toEqual([]);
  });

  it('fills blank fields only and adds the amount with a note and a new name', async () => {
    tab = [HEADER, row({ total: '', category: '' })];
    await sync();
    const p = db.projects[0];
    expect(p).toMatchObject({ totalValueCents: null, name: 'client_ORD-1 | app_oreo | $ —', category: null });
    p.salesEmployeeId = 'E7';
    tab = [HEADER, row({ total: '$5,000', category: 'Web', eid: 'E100' })];
    expect(await sync()).toMatchObject({ filled: 1 });
    expect(p).toMatchObject({ totalValueCents: 500000n, name: 'client_ORD-1 | app_oreo | $5,000', category: 'Web', salesEmployeeId: 'E7' });
    expect(db.events).toEqual([expect.objectContaining({ type: 'AMOUNT_ADDED', meta: { amount: '$5,000' } })]);
    // Neither the amount nor a filled field is overwritten later.
    db.events = [];
    tab = [HEADER, row({ total: '$9,000', category: 'Apps' })];
    expect(await sync()).toMatchObject({ filled: 0 });
    expect(p).toMatchObject({ totalValueCents: 500000n, category: 'Web' });
    expect(db.events).toEqual([]);
  });

  it('matches the team part of Delivered By to a team name when there is no mapping', async () => {
    db.tree = db.tree.map((n) => (n.id === 'team-5' ? { ...n, name: 'FSD Team 5' } : n));
    tab = [HEADER, row({ order: 'N1', team: 'fsd  TEAM 5 | Adnan' }), row({ order: 'N2', team: 'FSD Team 5' })];
    expect(await sync()).toMatchObject({ created: 2, errors: 0 });
    expect(db.projects.map((p) => [p.orderNumber, p.teamId, p.serviceLineId])).toEqual([
      ['N1', 'team-5', 'sl-fsd'],
      ['N2', 'team-5', 'sl-fsd'],
    ]);
  });

  it('lets an explicit mapping win over a team name', async () => {
    db.tree = db.tree.map((n) => (n.id === 'team-5' ? { ...n, name: 'FSD Team 4' } : n));
    tab = [HEADER, row({ order: 'M1', team: 'FSD Team 4 | Rifat' })];
    await sync();
    expect(db.projects[0].teamId).toBe('team-4');
  });

  it('a name that two teams share, or no team has, leaves the project without a team', async () => {
    db.tree = [
      ...db.tree.map((n) => (n.id === 'team-5' ? { ...n, name: 'Shared Team' } : n)),
      { id: 'team-6', name: 'Shared Team', type: 'TEAM', departmentKind: null, parentId: 'sl-fsd', isActive: true },
    ];
    tab = [HEADER, row({ order: 'S1', team: 'Shared Team | Ann' }), row({ order: 'S2', team: 'Nobody Team | Bob' })];
    expect(await sync()).toMatchObject({ created: 2, errors: 2 });
    expect(db.projects.every((p) => p.teamId === null)).toBe(true);
    const byOrder = Object.fromEntries(db.issues.map((i) => [i.orderNumber, i]));
    expect(byOrder.S1.reason).toBe('UNKNOWN_TEAM');
    expect(byOrder.S1.detail).toContain('more than one team');
    expect(byOrder.S2.reason).toBe('UNKNOWN_TEAM');
  });

  it('ignores an inactive team and a team under no service line when matching by name', async () => {
    db.tree = [
      ...db.tree.map((n) => (n.id === 'team-5' ? { ...n, name: 'Old Team', isActive: false } : n)),
      { id: 'team-9', name: 'Loose Team', type: 'TEAM', departmentKind: null, parentId: 'ops', isActive: true },
    ];
    tab = [HEADER, row({ order: 'I1', team: 'Old Team | Ann' }), row({ order: 'I2', team: 'Loose Team | Bob' })];
    await sync();
    expect(db.projects.every((p) => p.teamId === null)).toBe(true);
    expect(db.issues.find((i) => i.orderNumber === 'I2')!.detail).toContain('no service line');
  });

  it('imports a row with no instruction sheet or a bad amount, and flags it (ADR 0020)', async () => {
    tab = [
      [...HEADER, 'Instruction Sheet'],
      [...row({ order: 'W1' }), ''],
      [...row({ order: 'W2' }), 'https://x.test/i'],
      [...row({ order: 'W3', amount: '' }), 'https://x.test/i'],
      [...row({ order: 'W4', amount: 'lots' }), 'https://x.test/i'],
    ];
    expect(await sync()).toMatchObject({ created: 4, errors: 3 });
    const by = Object.fromEntries(db.issues.map((i) => [i.orderNumber, i]));
    expect(by.W1.reason).toBe('MISSING_INSTRUCTION_SHEET');
    expect(by.W3).toMatchObject({ reason: 'BAD_AMOUNT', detail: 'Delivered Amount is empty' });
    expect(by.W4).toMatchObject({ reason: 'BAD_AMOUNT', detail: 'Delivered Amount: lots' });
    expect(by.W2).toBeUndefined();
    // A new project keeps its Instruction Sheet link; a missing one is stored as null.
    const proj = (o: string) => db.projects.find((p) => p.orderNumber === o)!;
    expect(proj('W2').instructionUrl).toBe('https://x.test/i');
    expect(proj('W1').instructionUrl ?? null).toBeNull();
    // Once the sheet is fixed, the next run resolves them and fills the link in.
    tab = [[...HEADER, 'Instruction Sheet'], [...row({ order: 'W1' }), 'https://x.test/i'], [...row({ order: 'W3', amount: '$5.00' }), 'https://x.test/i']];
    await sync();
    expect(db.issues.filter((i) => ['W1', 'W3'].includes(i.orderNumber) && i.resolvedAt === null)).toHaveLength(0);
    expect(proj('W1').instructionUrl).toBe('https://x.test/i');
  });

  it('marks a project Not in sheet when its row loses the client, and reports the row', async () => {
    await sync();
    tab = [HEADER, row({ client: '' })];
    await sync();
    expect(db.projects).toHaveLength(1);
    expect(db.projects[0].notInSheetAt).toEqual(NOW);
    expect(db.issues[0].reason).toBe('MISSING_REQUIRED_VALUE');
  });

  it('imports an order whose E. ID is unknown or empty, keeping the text, and links the seller when the ID is a user', async () => {
    tab = [HEADER, row({ order: 'U1', eid: 'E999' }), row({ order: 'U2', eid: '' }), row({ order: 'U3', eid: 'E100' })];
    expect(await sync()).toMatchObject({ created: 3, errors: 0 });
    const by = Object.fromEntries(db.projects.map((p) => [p.orderNumber, p]));
    expect(by.U1).toMatchObject({ salesPersonId: null, salesEmployeeId: 'E999' });
    expect(by.U2).toMatchObject({ salesPersonId: null, salesEmployeeId: null });
    expect(by.U3.salesPersonId).not.toBeNull();
    expect(by.U3.salesEmployeeId).toBe('E100');
  });

  it('stops on a missing required header, keeps the data, logs the run and tells Super Admin once', async () => {
    await sync();
    tab = [HEADER.filter((h) => h !== 'Client User ID'), ['x']];
    const first = await sync();
    expect(first).toMatchObject({ status: 'failed', ok: false });
    expect(db.projects).toHaveLength(1);
    expect(db.source!.lastError).toContain('Client User ID');
    expect(db.runs.at(-1)).toMatchObject({ ok: false, message: expect.stringContaining('Client User ID') });
    expect(notifyNow).toHaveBeenCalledTimes(1);
    expect((notifyNow.mock.calls[0] as any[])[1]).toBe('SYNC_ERROR');
    await sync();
    expect(notifyNow).toHaveBeenCalledTimes(1);
  });

  it('a missing optional header such as Delivered By does not stop the run', async () => {
    const at = HEADER.indexOf('Delivered By');
    tab = [HEADER.filter((h) => h !== 'Delivered By'), row().filter((_, i) => i !== at)];
    expect(await sync()).toMatchObject({ status: 'done', created: 1 });
    expect(db.projects[0].teamId).toBeNull();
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

  it('a key seen in a new month source keeps its project and its team', async () => {
    await sync();
    db.source = { ...db.source!, id: 'src-2', tabName: 'Dec' };
    tab = [HEADER, row({ order: 'ORD-9', client: 'client_ORD-1', team: 'Team Five' })];
    expect(await sync()).toMatchObject({ created: 0 });
    expect(db.projects).toHaveLength(1);
    expect(db.projects[0]).toMatchObject({ sourceId: 'src-1', teamId: 'team-4', orderNumber: 'ORD-1' });
  });

  it('publishes one event per team that got a project to that team\'s members', async () => {
    await sync();
    expect(broadcast).toHaveBeenCalledTimes(1);
    const [users, event] = broadcast.mock.calls[0] as any[];
    expect(users).toEqual(['u-lead']);
    expect(event).toEqual({ type: 'projects_changed', teamId: 'team-4' });
    broadcast.mockClear();
    await sync();
    expect(broadcast).not.toHaveBeenCalled();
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

  it('skips filler rows that only hold formula amounts, but still reports a real row that lost its client', async () => {
    const filler = new Array(12).fill('');
    filler[8] = '$0.00';
    const orphan = row({ order: 'O-1', client: '' });
    tab = [HEADER, row(), filler, filler, orphan];
    const out = await sync();
    expect(out).toMatchObject({ created: 1, errors: 1 });
    expect(db.issues).toHaveLength(1);
    expect(db.issues[0]).toMatchObject({ reason: 'MISSING_REQUIRED_VALUE', detail: 'Client User ID' });
  });
  // ADR 0046: more than 5 new projects for one Operation team in one run send that team one summary.
  describe('bulk notices', () => {
    const rows = (n: number, prefix: string, team = 'FSD Team 4 | Rifat') =>
      Array.from({ length: n }, (_, i) => row({ order: `${prefix}-${i + 1}`, team }));
    const perProject = () => notify.mock.calls.filter((c) => c[2] === 'PROJECT_TEAM_CHANGED');
    const summaries = () => notify.mock.calls.filter((c) => c[2] === 'PROJECT_BULK_ASSIGNED');

    // T-281: the Lead is silent unless "Play sound for every notification" is on. ADR 0077: the Ops Manager gets it too.
    it('6 new projects for one team give one summary to the team and its Lead, with a push to My Work', async () => {
      db.leadSound = ['u-lead'];
      tab = [HEADER, ...rows(6, 'S')];
      expect(await sync()).toMatchObject({ created: 6 });
      expect(perProject()).toHaveLength(0);
      expect(summaries()).toHaveLength(1);
      const [, to, , payload] = summaries()[0];
      expect([...to].sort()).toEqual(['u-lead', 'u-mgr']);
      expect(payload).toMatchObject({ projectId: null, teamId: 'team-4', count: 6, popup: true, text: '6 new projects assigned · Team Four' });
      // ADR 0051: the push travels with the notice into the fan-out job.
      const opts = (summaries()[0] as unknown[])[4] as { push: { userIds: string[]; notice: Record<string, unknown> } };
      expect([...opts.push.userIds].sort()).toEqual(['u-lead', 'u-mgr']);
      expect(opts.push.notice).toMatchObject({ title: '6 new projects assigned · Team Four', url: '/projects', type: 'PROJECT_BULK_ASSIGNED' });
    });

    it('3 new projects give three notices and no summary', async () => {
      tab = [HEADER, ...rows(3, 'T')];
      expect(await sync()).toMatchObject({ created: 3 });
      expect(perProject()).toHaveLength(3);
      expect(summaries()).toHaveLength(0);
    });

    it('5 new projects still give one notice each', async () => {
      tab = [HEADER, ...rows(5, 'F')];
      await sync();
      expect(perProject()).toHaveLength(5);
      expect(summaries()).toHaveLength(0);
    });

    it('counts per team: 6 for one team give a summary, 2 for another give two notices', async () => {
      db.aliases.push({ text: 'fsd team 5', teamId: 'team-5' });
      tab = [HEADER, ...rows(6, 'A'), ...rows(2, 'B', 'FSD Team 5')];
      expect(await sync()).toMatchObject({ created: 8 });
      expect(summaries()).toHaveLength(1);
      expect(summaries()[0][3]).toMatchObject({ teamId: 'team-4', count: 6 });
      // T-281: with sound off the Lead still gets the row, but no push; ADR 0077: the Manager gets the push.
      expect(((summaries()[0] as unknown[])[4] as { push: { userIds: string[] } }).push.userIds).toEqual(['u-mgr']);
      expect(perProject()).toHaveLength(2);
      expect(perProject().every((c) => (c[3] as { toTeamId: string }).toTeamId === 'team-5')).toBe(true);
      expect([...perProject()[0][1]].sort()).toEqual(['u-co5', 'u-dev5', 'u-lead5', 'u-mgr']);
    });

    it('team fills count as new projects for that team', async () => {
      tab = [HEADER, ...rows(6, 'G', 'Ghost Team')];
      await sync();
      notify.mockClear();
      db.aliases.push({ text: 'ghost team', teamId: 'team-5' });
      expect(await sync()).toMatchObject({ filled: 6 });
      expect(perProject()).toHaveLength(0);
      expect(summaries()).toHaveLength(1);
      expect(summaries()[0][3]).toMatchObject({ teamId: 'team-5', count: 6, text: '6 new projects assigned · Team Five' });
      // T-298: the Lead (and, ADR 0077, the Ops Manager); the team's Deputy and members get no summary.
      expect([...summaries()[0][1]].sort()).toEqual(['u-lead5', 'u-mgr']);
    });
  });
});
