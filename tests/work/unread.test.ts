import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-204 / ADR 0044: the `unread=1` filter on the project lists, the Open tab and the tab counts.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `UR-${tag}-${name}`, fullName: name, email: `ur-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));

let rakib: U, nadia: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let wipIds: string[] = [];

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const walk = async (as: U, path: string) => {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(as, `${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(res.status).toBe(200);
    ids.push(...(res.body.data as { id: string }[]).map((r) => r.id));
    cursor = res.body.meta.nextCursor;
    pages++;
    if (pages > 10) throw new Error('too many pages');
  } while (cursor);
  return { ids, pages };
};

// 56 WIP projects, all open. 0..49 have an event by Nadia. Rakib read 0..9 after it, and 10 before it. 50..54 have no
// events and 55 only an event by Rakib himself. Unread for Rakib: 10..49 = 40 projects.
beforeAll(async () => {
  [rakib, nadia] = await Promise.all([mk('Rakib'), mk('Nadia')]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({ data: [{ userId: rakib.id, unitId: crafters }, { userId: nadia.id, unitId: teamA }] });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `ur_${tag}`, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ur ${tag}`, createdById: rakib.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  const base = Date.UTC(2026, 10, 1);
  await prisma.project.createMany({
    data: Array.from({ length: 56 }, (_, i) => ({
      orderNumber: `UR-${tag}-${String(i).padStart(3, '0')}`,
      sourceId,
      rowHash: 'h',
      profileName: `ur_${tag}`,
      profileId: profile,
      clientUserId: `Client ${tag} ${i}`,
      name: `P ${tag} ${i}`,
      deliveredBy: 'x',
      teamId: crafters,
      serviceLineId: opsLine,
      status: 'WIP' as const,
      orderDate: new Date('2026-11-01'),
      lastSyncedAt: new Date(),
      workActivityAt: new Date(base + i * 60_000),
      workOpen: true,
    })),
  });
  wipIds = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `UR-${tag}-` } }, orderBy: { orderNumber: 'asc' }, select: { id: true } })).map((p) => p.id);
  const eventAt = new Date(Date.now() - 3_600_000);
  await prisma.workEvent.createMany({
    data: [
      ...wipIds.slice(0, 50).map((projectId) => ({ projectId, type: 'POSTED' as const, actorId: nadia.id, createdAt: eventAt })),
      { projectId: wipIds[55], type: 'POSTED' as const, actorId: rakib.id, createdAt: eventAt },
    ],
  });
  await prisma.workProjectRead.createMany({
    data: [
      ...wipIds.slice(0, 10).map((projectId) => ({ userId: rakib.id, projectId, lastReadAt: new Date() })),
      { userId: rakib.id, projectId: wipIds[10], lastReadAt: new Date(Date.now() - 2 * 3_600_000) },
    ],
  });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `UR-${tag}-` } }, [rakib.id]);
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `UR-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ur_${tag}` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  const userIds = [rakib.id, nadia.id];
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('unread=1', () => {
  it('pages only the unread projects, without repeats, across more than one page', async () => {
    const { ids, pages } = await walk(rakib, '/projects?tab=WIP&unread=1');
    expect(pages).toBe(2);
    expect(new Set(ids).size).toBe(40);
    expect(new Set(ids)).toEqual(new Set(wipIds.slice(10, 50)));
  });

  it('every row in the filtered list carries the unread dot', async () => {
    const res = await get(rakib, '/projects?tab=WIP&unread=1');
    expect((res.body.data as { unread: boolean }[]).every((r) => r.unread)).toBe(true);
  });

  it('without the flag every project is listed', async () => {
    const { ids } = await walk(rakib, '/projects?tab=WIP');
    expect(ids.length).toBe(56);
  });

  it('tab counts follow the filter and stay full without it', async () => {
    const on = await get(rakib, '/tab-counts?unread=1');
    const off = await get(rakib, '/tab-counts');
    expect(on.body.data.wip).toBe(40);
    expect(on.body.data.open).toBe(40);
    expect(off.body.data.wip).toBe(56);
    expect(off.body.data.open).toBe(56);
  });

  it('the Open tab list narrows the same way', async () => {
    const { ids } = await walk(rakib, '/open-projects?unread=1');
    expect(new Set(ids)).toEqual(new Set(wipIds.slice(10, 50)));
  });

  it('muted=1 lists only the projects the caller muted, in lists and counts', async () => {
    await prisma.projectMute.createMany({ data: [wipIds[12], wipIds[60 - 10]].map((projectId) => ({ userId: rakib.id, projectId })) });
    const { ids } = await walk(rakib, '/projects?tab=WIP&muted=1');
    expect(new Set(ids)).toEqual(new Set([wipIds[12], wipIds[50]]));
    expect((await get(rakib, '/tab-counts?muted=1')).body.data.wip).toBe(2);
    const both = await get(rakib, '/tab-counts?muted=1&unread=1');
    expect(both.body.data.wip).toBe(1);
    expect((await get(nadia, '/tab-counts?muted=1')).body.data.wip).toBe(0);
    expect((await get(rakib, '/queue?muted=1')).status).toBe(200);
    await prisma.projectMute.deleteMany({ where: { userId: rakib.id } });
  });

  it('own activity is not unread, and the project list carries the amount in cents', async () => {
    const mine = await get(rakib, '/projects?tab=WIP&unread=1&limit=30');
    expect((mine.body.data as { id: string }[]).some((r) => r.id === wipIds[55])).toBe(false);
    expect(mine.body.data[0]).toHaveProperty('amountCents', null);
  });
});
