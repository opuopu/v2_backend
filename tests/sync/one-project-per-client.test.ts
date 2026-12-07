import { randomUUID } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-169 / ADR 0035: one project per Client User ID + Profile. Real database; the sheet read is a stub.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ broadcast: async () => undefined }));
vi.mock('../../src/modules/Issue/issue.link', () => ({ linkIssues: async () => 0 }));
const { groupSync, notifyNow } = vi.hoisted(() => ({ groupSync: vi.fn(async (_id: string) => undefined), notifyNow: vi.fn(async () => undefined) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: groupSync }));
vi.mock('../../src/modules/Notification/notification.service', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Notification/notification.service')>()),
  notifyNow,
}));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { syncSource } from '../../src/modules/Sync/kam.sync';
import { formatAmount, projectKeyOf, projectName } from '../../src/modules/Sync/project.name';

const tag = randomUUID().slice(0, 8);
const client = (n: number) => `C-${tag}-${n}`;
const PROFILE = `Prof ${tag}`;
const TEAM_A = `Code Crafters ${tag}`;
const TEAM_B = `Pixel Pushers ${tag}`;

const HEADER = ['Order Number', 'E. ID', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Category'];
type Cells = Partial<Record<(typeof HEADER)[number], string>>;
const rowOf = (o: Cells): string[] => HEADER.map((h) => o[h] ?? '');
const mkRow = (n: number, o: Cells = {}): string[] =>
  rowOf({ 'Profile Name': PROFILE, 'Client User ID': client(n), 'Delivered By': '', 'Order status': 'WIP', 'Incoming Date': '2026-11-10', ...o });

let sheet: string[][] = [HEADER];
const deps = { readTab: async () => sheet };
let sourceId = '';
let adminId = '';
let memberId = '';
let teamA = '';
let teamB = '';
const made: string[] = [];

const run = async () => {
  const source = await prisma.sheetSource.findUniqueOrThrow({ where: { id: sourceId } });
  return syncSource(source, deps, { trigger: 'MANUAL', userId: adminId }, true);
};
const done = async () => {
  const out = await run();
  if (out.status === 'no-source') throw new Error('no source');
  return out;
};
const byKey = (n: number) => prisma.project.findMany({ where: { projectKey: projectKeyOf(client(n), PROFILE) }, orderBy: { createdAt: 'asc' } });
const one = async (n: number) => {
  const rows = await byKey(n);
  expect(rows).toHaveLength(1);
  return rows[0];
};

beforeAll(async () => {
  const admin = await prisma.user.create({
    data: { employeeId: `OP-${tag}-A`, fullName: 'Admin', email: `op-${tag}-a@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
  adminId = admin.id;
  memberId = (
    await prisma.user.create({
      data: { employeeId: `OP-${tag}-M`, fullName: 'Member', email: `op-${tag}-m@example.test`, accountStatus: 'ACTIVE' },
      select: { id: true },
    })
  ).id;
  const unit = async (name: string, type: 'DEPARTMENT' | 'SERVICE_LINE' | 'TEAM', parentId?: string) => {
    const id = (
      await prisma.orgUnit.create({
        data: { name, type, parentId, ...(type === 'DEPARTMENT' ? { departmentKind: 'OPERATION' as const } : {}) },
        select: { id: true },
      })
    ).id;
    made.push(id);
    return id;
  };
  const dept =
    (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id ??
    (await unit(`Ops ${tag}`, 'DEPARTMENT'));
  const line = await unit(`Line ${tag}`, 'SERVICE_LINE', dept);
  teamA = await unit(TEAM_A, 'TEAM', line);
  teamB = await unit(TEAM_B, 'TEAM', line);
  // T-294: with no order assignee, the Operation side's notice goes to the team Lead only, so this member is the Lead.
  await prisma.membership.create({ data: { userId: memberId, unitId: teamA, position: 'HEAD' } });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `t ${tag}`, createdById: adminId },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  groupSync.mockClear();
  notifyNow.mockClear();
  sheet = [HEADER];
});

afterAll(async () => {
  const projects = await prisma.project.findMany({ where: { clientUserId: { startsWith: `C-${tag}-` } }, select: { id: true } });
  const ids = projects.map((p) => p.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: [adminId, memberId] } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  // ADR 0048: the sync records the unknown test profile as unassigned.
  await prisma.profile.deleteMany({ where: { name: { contains: tag } } });
  await prisma.syncRun.deleteMany({ where: { userId: adminId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.teamAlias.deleteMany({ where: { teamId: { in: [teamA, teamB] } } });
  await prisma.membership.deleteMany({ where: { userId: memberId } });
  for (const id of [...made].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: [adminId, memberId] } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('name helper', () => {
  it('builds the name and key', () => {
    expect(formatAmount(BigInt(500000))).toBe('$5,000');
    expect(formatAmount(BigInt(123456789))).toBe('$1,234,567');
    expect(formatAmount(null)).toBe('$ —');
    expect(projectName('Bob_1', 'Prof X', null)).toBe('Bob_1 | Prof X | $ —');
    expect(projectKeyOf(' Bob ', ' Prof X ')).toBe('bob|prof x');
  });
});

describe('creating', () => {
  it('creates one project per key and never duplicates on repeat runs', async () => {
    sheet = [HEADER, mkRow(1, { 'Order Number': `ORD-${tag}-1` }), mkRow(1, { 'Order Number': `ORD-${tag}-2` }), mkRow(2)];
    const first = await done();
    expect(first.status).toBe('done');
    expect(first).toMatchObject({ ok: true, created: 2, rowsRead: 3 });
    const again = await done();
    expect(again).toMatchObject({ ok: true, created: 0, filled: 0 });
    const p = await one(1);
    expect(p.orderNumber).toBe(`ORD-${tag}-1`);
    expect(p.name).toBe(`${client(1)} | ${PROFILE} | $ —`);
    expect(await prisma.syncRun.count({ where: { userId: adminId, ok: true } })).toBeGreaterThanOrEqual(2);
  });

  it('creates with no amount and no team, and lists unmatched Delivered By text', async () => {
    sheet = [HEADER, mkRow(3, { 'Delivered By': `Nobody Team ${tag} | Bob` }), mkRow(4)];
    await done();
    const p = await one(3);
    expect(p).toMatchObject({ teamId: null, serviceLineId: null, totalValueCents: null, deliveredBy: `Nobody Team ${tag} | Bob` });
    expect((await one(4)).teamId).toBeNull();
    const issues = await prisma.syncIssue.findMany({ where: { sourceId, reason: 'UNKNOWN_TEAM', resolvedAt: null } });
    expect(issues).toHaveLength(1);
  });

  it('matches a team by name and takes the status of the row with the latest Incoming Date', async () => {
    sheet = [
      HEADER,
      mkRow(5, { 'Delivered By': `${TEAM_A} | Rifat`, 'Order status': 'WIP', 'Incoming Date': '2026-11-01', 'Total Project Value': '5000' }),
      mkRow(5, { 'Order status': 'Delivered', 'Incoming Date': '2026-11-20' }),
      mkRow(5, { 'Order status': 'Maintenance', 'Incoming Date': '2026-11-05' }),
    ];
    await done();
    const p = await one(5);
    expect(p).toMatchObject({ status: 'DELIVERED', teamId: teamA, totalValueCents: BigInt(500000) });
    expect(p.name).toBe(`${client(5)} | ${PROFILE} | $5,000`);
  });

  it('creates a new row with a bad status as WIP and logs it', async () => {
    sheet = [HEADER, mkRow(6, { 'Order status': 'Banana' })];
    await done();
    expect((await one(6)).status).toBe('WIP');
    const issue = await prisma.syncIssue.findFirst({ where: { sourceId, reason: 'BAD_VALUE', resolvedAt: null } });
    expect(issue?.detail).toContain('Banana');
  });

  it('does not create the same key twice when two runs start together', async () => {
    sheet = [HEADER, mkRow(7)];
    await Promise.all([run(), run(), run()]);
    expect(await byKey(7)).toHaveLength(1);
  });

  it('still works when the columns move', async () => {
    const moved = [...HEADER].reverse();
    const row = (o: Cells) => moved.map((h) => o[h] ?? '');
    sheet = [moved, row({ 'Profile Name': PROFILE, 'Client User ID': client(8), 'Order status': 'WIP', Category: 'Web' })];
    await done();
    expect((await one(8)).category).toBe('Web');
  });
});

describe('existing projects', () => {
  it('a later row only changes the status and fills blanks', async () => {
    sheet = [HEADER, mkRow(9, { Category: 'Web', 'Order Number': `ORD-${tag}-9` })];
    await done();
    const before = await one(9);
    sheet = [
      HEADER,
      mkRow(9, { 'Order Number': `ORD-${tag}-99`, Category: 'Mobile', 'Order status': 'Maintenance', 'Incoming Date': '2026-12-01', 'Delivered By': `Nobody ${tag}` }),
    ];
    const out = await done();
    expect(out.status === 'done' && out.created).toBe(0);
    const after = await one(9);
    expect(after.id).toBe(before.id);
    expect(after).toMatchObject({ status: 'MAINTENANCE', category: 'Web', orderNumber: `ORD-${tag}-9` });
    expect(after.deliveredBy).toBe(`Nobody ${tag}`);
    const note = await prisma.workEvent.findFirst({ where: { projectId: after.id, type: 'KAM_STATUS' } });
    expect(note?.meta).toMatchObject({ from: 'WIP', to: 'MAINTENANCE' });
    expect(await prisma.syncRun.count({ where: { userId: adminId } })).toBeGreaterThan(0);
  });

  it('uses the oldest project when several share a key', async () => {
    const base = { sourceId, rowHash: 'x', profileName: PROFILE, clientUserId: client(10), status: 'WIP' as const, lastSyncedAt: new Date(), projectKey: projectKeyOf(client(10), PROFILE) };
    const old = await prisma.project.create({ data: { ...base, name: 'old', createdAt: new Date('2026-01-01') } });
    const young = await prisma.project.create({ data: { ...base, name: 'young', createdAt: new Date('2026-06-01') } });
    sheet = [HEADER, mkRow(10, { 'Order status': 'Delivered' })];
    await done();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('DELIVERED');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: young.id } })).status).toBe('WIP');
    expect(await byKey(10)).toHaveLength(2);
  });

  it('filling the amount writes the note and recomputes the name; a set amount is never overwritten', async () => {
    sheet = [HEADER, mkRow(11)];
    await done();
    sheet = [HEADER, mkRow(11, { 'Total Project Value': '$5,000' })];
    expect(await done()).toMatchObject({ filled: 1 });
    const p = await one(11);
    expect(p.name).toBe(`${client(11)} | ${PROFILE} | $5,000`);
    const note = await prisma.workEvent.findFirst({ where: { projectId: p.id, type: 'AMOUNT_ADDED' } });
    expect(note?.meta).toMatchObject({ amount: '$5,000' });

    sheet = [HEADER, mkRow(11, { 'Total Project Value': '9000' })];
    expect(await done()).toMatchObject({ filled: 0 });
    expect((await one(11)).totalValueCents).toBe(BigInt(500000));
    expect(await prisma.workEvent.count({ where: { projectId: p.id, type: 'AMOUNT_ADDED' } })).toBe(1);
  });

  it('filling the team writes the note, tells the team, joins the group; a set team never moves', async () => {
    sheet = [HEADER, mkRow(12, { 'Delivered By': `Unknown ${tag}` })];
    await done();
    const p = await one(12);
    expect(p.teamId).toBeNull();
    groupSync.mockClear();

    await prisma.teamAlias.create({ data: { text: `unknown ${tag}`, teamId: teamA, createdById: adminId } });
    expect(await done()).toMatchObject({ filled: 1 });
    const filled = await one(12);
    expect(filled.teamId).toBe(teamA);
    expect(filled.serviceLineId).not.toBeNull();
    const note = await prisma.workEvent.findFirst({ where: { projectId: p.id, type: 'TEAM_ASSIGNED' } });
    expect(note?.meta).toMatchObject({ teamId: teamA, teamName: TEAM_A });
    const told = await prisma.notification.findMany({ where: { recipientId: memberId } });
    expect(JSON.stringify(told.map((n) => n.payload))).toContain(`New project assigned: ${filled.name}`);
    expect(groupSync).toHaveBeenCalledWith(p.id);

    // The sheet now names another team: the project stays where it is.
    sheet = [HEADER, mkRow(12, { 'Delivered By': `${TEAM_B} | Sam` })];
    expect(await done()).toMatchObject({ filled: 0 });
    expect((await one(12)).teamId).toBe(teamA);
    expect(await prisma.workEvent.count({ where: { projectId: p.id, type: 'TEAM_ASSIGNED' } })).toBe(1);
  });
});

describe('failed runs', () => {
  it('a missing key header changes nothing and logs a failed run', async () => {
    const before = await prisma.project.count({ where: { clientUserId: { startsWith: `C-${tag}-` } } });
    sheet = [['Order Number', 'Profile Name'], ['x', 'y']];
    const out = await done();
    expect(out).toMatchObject({ status: 'failed', ok: false });
    expect(out.status === 'failed' && out.message).toContain('Client User ID');
    expect(await prisma.project.count({ where: { clientUserId: { startsWith: `C-${tag}-` } } })).toBe(before);
    const last = await prisma.syncRun.findFirst({ where: { userId: adminId }, orderBy: { startedAt: 'desc' } });
    expect(last).toMatchObject({ ok: false, trigger: 'MANUAL' });
    expect(last?.message).toContain('Client User ID');
  });

  it('a failed read changes nothing and logs a failed run', async () => {
    const before = await prisma.project.count({ where: { clientUserId: { startsWith: `C-${tag}-` } } });
    const source = await prisma.sheetSource.findUniqueOrThrow({ where: { id: sourceId } });
    const out = await syncSource(
      source,
      {
        readTab: async () => {
          throw new Error('Sheet unreachable');
        },
      },
      { trigger: 'SCHEDULE' },
      true,
    );
    expect(out).toMatchObject({ status: 'failed', message: 'Sheet unreachable' });
    expect(await prisma.project.count({ where: { clientUserId: { startsWith: `C-${tag}-` } } })).toBe(before);
    const failed = await prisma.syncRun.findFirst({ where: { message: 'Sheet unreachable' }, orderBy: { startedAt: 'desc' } });
    expect(failed).toMatchObject({ ok: false, trigger: 'SCHEDULE' });
    await prisma.syncRun.deleteMany({ where: { message: 'Sheet unreachable' } });
  });
});
