import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-205 / ADR 0045: the waiting part of the Open tab is one row per project, oldest waiting first, paged by project.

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
    data: { employeeId: `QP-${tag}-${name}`, fullName: name, email: `qp-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));

let rakib: U, nadia: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let ids: Record<'A' | 'B' | 'C' | 'D' | 'E', string>;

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

const t0 = Date.now() - 20 * 3_600_000;
const at = (min: number) => new Date(t0 + min * 60_000);

// Times in minutes after t0. C: 5 | A: 10, 50 | D: 10 (same oldest time as A) | B: 20, 30, 40 | E: only a Done item.
beforeAll(async () => {
  [rakib, nadia] = await Promise.all([mk('Rakib'), mk('Nadia')]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({ data: [{ userId: rakib.id, unitId: crafters }, { userId: nadia.id, unitId: teamA }] });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `qp_${tag}`, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `qp ${tag}`, createdById: rakib.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  await prisma.project.createMany({
    data: (['A', 'B', 'C', 'D', 'E'] as const).map((k) => ({
      orderNumber: `QP-${tag}-${k}`,
      sourceId,
      rowHash: 'h',
      profileName: `qp_${tag}`,
      profileId: profile,
      clientUserId: `Client ${k}`,
      name: `P ${k}`,
      deliveredBy: 'x',
      teamId: crafters,
      serviceLineId: opsLine,
      status: 'WIP' as const,
      orderDate: new Date('2026-11-01'),
      lastSyncedAt: new Date(),
      workOpen: true,
    })),
  });
  const rows = await prisma.project.findMany({ where: { orderNumber: { startsWith: `QP-${tag}-` } }, select: { id: true, orderNumber: true } });
  ids = Object.fromEntries(rows.map((r) => [r.orderNumber!.slice(-1), r.id])) as typeof ids;
  const item = (k: keyof typeof ids, min: number, status: 'NEW' | 'ACKNOWLEDGED' | 'DONE' = 'NEW') => ({
    projectId: ids[k],
    kind: 'CLIENT_MESSAGE' as const,
    fromSide: 'SALES' as const,
    body: `${k}${min}`,
    status,
    createdById: nadia.id,
    createdAt: at(min),
  });
  await prisma.workItem.createMany({
    data: [item('C', 5), item('A', 10), item('A', 50, 'ACKNOWLEDGED'), item('D', 10), item('B', 20), item('B', 30), item('B', 40), item('E', 15, 'DONE')],
  });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `QP-${tag}-` } }, [rakib.id]);
});

afterAll(async () => {
  await prisma.workItem.deleteMany({ where: { project: { orderNumber: { startsWith: `QP-${tag}-` } } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `QP-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `qp_${tag}` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  const userIds = [rakib.id, nadia.id];
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

type Row = { id: string; project: { id: string }; waitingCount: number; newCount: number; late: boolean; oldestWaiting: { body: string }; latestWaiting: { body: string; status: string } };

describe('queue by project', () => {
  it('lists each project once, oldest waiting first, with ties broken by project id', async () => {
    const res = await get(rakib, '/queue');
    const rows = res.body.data as Row[];
    const order = rows.map((r) => r.project.id);
    expect(new Set(order).size).toBe(order.length);
    const mine = order.filter((id) => Object.values(ids).includes(id));
    const tied = [ids.A, ids.D].sort();
    expect(mine).toEqual([ids.C, ...tied, ids.B]);
    expect(order.includes(ids.E)).toBe(false);
  });

  it('counts the waiting items per project and names the oldest and latest', async () => {
    const rows = (await get(rakib, '/queue')).body.data as Row[];
    const row = (k: keyof typeof ids) => rows.find((r) => r.project.id === ids[k])!;
    expect(row('B')).toMatchObject({ waitingCount: 3, newCount: 3, late: true, oldestWaiting: { body: 'B20' }, latestWaiting: { body: 'B40' } });
    expect(row('A')).toMatchObject({ waitingCount: 2, newCount: 1, oldestWaiting: { body: 'A10' }, latestWaiting: { body: 'A50', status: 'ACKNOWLEDGED' } });
    expect(row('C')).toMatchObject({ waitingCount: 1, id: ids.C });
  });

  it('pages by project: a project never repeats and the pages join into the full order', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(rakib, `/queue?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...(res.body.data as Row[]).map((r) => r.project.id));
      cursor = res.body.meta.nextCursor;
      pages++;
      if (pages > 20) throw new Error('too many pages');
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    const full = ((await get(rakib, '/queue')).body.data as Row[]).map((r) => r.project.id);
    expect(seen).toEqual(full);
  });

  it('tab counts count projects (ADR 0056: open projects, no waiting split)', async () => {
    const rows = (await get(rakib, '/queue')).body.data as Row[];
    const counts = (await get(rakib, '/tab-counts')).body.data as { open: number; waiting?: number };
    expect(counts.waiting).toBeUndefined();
    expect(counts.open).toBeGreaterThanOrEqual(rows.length);
  });

  it('since returns the project row once, even if several of its items changed, with its id in changedIds', async () => {
    const t = new Date(Date.now() - 1000);
    await prisma.workItem.updateMany({ where: { projectId: ids.B }, data: { statusChangedAt: new Date() } });
    const res = await get(rakib, `/queue?since=${t.toISOString()}`);
    const rows = res.body.data as Row[];
    expect(rows.map((r) => r.project.id)).toEqual([ids.B]);
    expect(res.body.meta.changedIds).toContain(ids.B);
    expect(res.body.meta.nextCursor).toBeNull();
  });

  it('a cursor without a time answers 400', async () => {
    const bad = Buffer.from(JSON.stringify({ p: 0, id: 'x' }), 'utf8').toString('base64url');
    expect((await get(rakib, `/queue?cursor=${bad}`)).status).toBe(400);
  });
});
