import { randomUUID } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-222 / ADR 0048: unknown sheet profiles become unassigned profiles, old names still match, project names
// follow the portal profile name, and adding a profile re-links its projects. Real database; the sheet is a stub.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ broadcast: async () => undefined, broadcastStrict: async () => undefined }));
vi.mock('../../src/modules/Issue/issue.link', () => ({ linkIssues: async () => 0 }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { relinkProjects } from '../../src/lib/profileNames';
import { syncSource } from '../../src/modules/Sync/kam.sync';

const tag = randomUUID().slice(0, 8);
const client = (n: string) => `KP-${tag}-${n}`;
const prof = (n: string) => `kp ${tag} ${n}`;

const HEADER = ['Order Number', 'E. ID', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value'];
type Cells = Partial<Record<(typeof HEADER)[number], string>>;
const mkRow = (c: string, profile: string, o: Cells = {}): string[] => {
  const cells: Cells = { 'Profile Name': profile, 'Client User ID': client(c), 'Order status': 'WIP', 'Incoming Date': '2026-11-10', 'Total Project Value': '1000', ...o };
  return HEADER.map((h) => cells[h] ?? '');
};

let sheet: string[][] = [HEADER];
const deps = { readTab: async () => sheet };
let sourceId = '';
let adminId = '';

const run = async () => {
  const source = await prisma.sheetSource.findUniqueOrThrow({ where: { id: sourceId } });
  const out = await syncSource(source, deps, { trigger: 'MANUAL', userId: adminId }, true);
  if (out.status !== 'done') throw new Error(`sync ${out.status}: ${'message' in out ? out.message : ''}`);
  return out;
};
const projectOf = (c: string) => prisma.project.findFirstOrThrow({ where: { clientUserId: client(c) } });

beforeAll(async () => {
  adminId = (
    await prisma.user.create({
      data: { employeeId: `KP-${tag}-A`, fullName: 'Admin', email: `kp-${tag}-a@example.test`, accountStatus: 'ACTIVE' },
      select: { id: true },
    })
  ).id;
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `kp ${tag}`, createdById: adminId },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  sheet = [HEADER];
});

afterAll(async () => {
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `KP-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.syncIssue.deleteMany({ where: { sourceId } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { name: { contains: tag } } });
  await prisma.syncRun.deleteMany({ where: { userId: adminId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: adminId } });
  await prisma.$disconnect();
});

describe('unknown sheet profiles', () => {
  it('creates one unassigned profile per new name, links its rows and counts it in the log', async () => {
    sheet = [HEADER, mkRow('u1', prof('fresh')), mkRow('u2', ` ${prof('FRESH')} `), mkRow('u3', prof('fresh'))];
    const out = await run();
    expect(out.newProfiles).toBe(1);
    expect(out.message).toBe('1 new unassigned profile');
    const made = await prisma.profile.findMany({ where: { nameKey: prof('fresh') } });
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ name: prof('fresh'), salesTeamId: null, isActive: true });
    for (const c of ['u1', 'u2', 'u3']) expect((await projectOf(c)).profileId).toBe(made[0].id);
    const runRow = await prisma.syncRun.findFirst({ where: { userId: adminId }, orderBy: { startedAt: 'desc' } });
    expect(runRow?.message).toBe('1 new unassigned profile');
  });

  it('a second run creates nothing new', async () => {
    sheet = [HEADER, mkRow('u1', prof('fresh'))];
    const out = await run();
    expect(out.newProfiles).toBe(0);
    expect(await prisma.profile.count({ where: { nameKey: prof('fresh') } })).toBe(1);
  });

  it('links older projects that already used the new name', async () => {
    const older = await prisma.project.create({
      data: {
        projectKey: `${client('old1').toLowerCase()}|${prof('later')}`, sourceId, rowHash: 'x', profileName: prof('LATER'),
        clientUserId: client('old1'), status: 'WIP', orderDate: new Date('2026-10-01'), valueCents: 1n, lastSyncedAt: new Date(),
      },
      select: { id: true },
    });
    sheet = [HEADER, mkRow('n1', prof('later'))];
    await run();
    const p = await prisma.profile.findFirstOrThrow({ where: { nameKey: prof('later') } });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: older.id } })).profileId).toBe(p.id);
  });

  it('a name held by an inactive profile is not linked and not created again', async () => {
    await prisma.profile.create({ data: { name: prof('sleeping'), isActive: false } });
    sheet = [HEADER, mkRow('s1', prof('sleeping'))];
    const out = await run();
    expect(out.newProfiles).toBe(0);
    expect((await projectOf('s1')).profileId).toBeNull();
    expect(await prisma.profile.count({ where: { nameKey: prof('sleeping') } })).toBe(1);
  });
});

describe('aliases and names', () => {
  it('an old name still links after a rename, and project names use the new name', async () => {
    const id = (await prisma.profile.create({ data: { name: prof('before') }, select: { id: true } })).id;
    await prisma.profile.update({ where: { id }, data: { name: prof('after') } });
    sheet = [HEADER, mkRow('a1', prof('before'))];
    const out = await run();
    expect(out.newProfiles).toBe(0);
    const p = await projectOf('a1');
    expect(p.profileId).toBe(id);
    expect(p.profileName).toBe(prof('before'));
    expect(p.name).toBe(`${client('a1')} | ${prof('after')} | $1,000`);
  });

  it('an amount change keeps the portal profile name', async () => {
    sheet = [HEADER, mkRow('a1', prof('before'), { 'Total Project Value': '' })];
    await run();
    sheet = [HEADER, mkRow('a2', prof('before'), { 'Total Project Value': '' })];
    await run();
    sheet = [HEADER, mkRow('a2', prof('before'), { 'Total Project Value': '2500' })];
    await run();
    expect((await projectOf('a2')).name).toBe(`${client('a2')} | ${prof('after')} | $2,500`);
  });

  it('relinkProjects links unlinked projects by any name and reports the count', async () => {
    const id = (await prisma.profile.create({ data: { name: prof('relink') }, select: { id: true } })).id;
    await prisma.profile.update({ where: { id }, data: { name: prof('relinked') } });
    const mk = (c: string, profileName: string) =>
      prisma.project.create({
        data: {
          projectKey: `${client(c).toLowerCase()}|x`, sourceId, rowHash: 'x', profileName, clientUserId: client(c), name: 'old',
          status: 'WIP', orderDate: new Date('2026-10-01'), valueCents: 1n, lastSyncedAt: new Date(),
        },
        select: { id: true },
      });
    const a = await mk('r1', prof('RELINK'));
    const b = await mk('r2', ` ${prof('relinked')}`);
    const linked = await prisma.$transaction((tx) => relinkProjects(tx, id));
    expect(linked).toBe(2);
    const rows = await prisma.project.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(rows.every((r) => r.profileId === id)).toBe(true);
    expect(rows.find((r) => r.id === a.id)?.name).toBe(`${client('r1')} | ${prof('relinked')} | $ —`);
  });
});
