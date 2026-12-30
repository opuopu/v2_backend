import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up (lists and visibility): the Leader of an extra Operation team sees the project in My projects,
// the Orders page (Team filter too), the Ops desk (marked extraTeam, not counted) and the thread lists, and acts in the
// thread. An unassigned order counts once, for the main team. A Leader of an unrelated team sees none of it. Real
// database; assertions look only at this file's rows.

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

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `XL-${tag}-${name}`, fullName: name, email: `xl-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const made: string[] = [];
let admin: U, leadA: U, leadB: U, leadC: U;
let line = '', teamA = '', teamB = '', teamC = '', profileId = '', sourceId = '', madeSource = false;
let sharedId = '', newOrderId = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.push(id);
  return id;
};

beforeAll(async () => {
  [admin, leadA, leadB, leadC] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Leada'), mk('Leadb'), mk('Leadc')]);
  line = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  teamA = await unit('Team Astra', 'TEAM', line);
  teamB = await unit('Tech Squad', 'TEAM', line);
  teamC = await unit('Other team', 'TEAM', line);
  const salesTeam = await unit('Sales team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: leadC.id, unitId: teamC, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `xl_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  const current = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (current) sourceId = current.id;
  else {
    const month = new Date(Date.UTC(2400 + Math.floor(Math.random() * 500), 0, 1));
    sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName: `xl ${tag}`, isCurrent: true, createdById: admin.id }, select: { id: true } })).id;
    madeSource = true;
  }
  // Main team A, extra team B. One new order nobody is assigned to; the thread waits on Operation.
  sharedId = (
    await prisma.project.create({
      data: {
        orderNumber: `XL-${tag}-1`, projectKey: `xl-${tag}-1|prof`, name: `XL-${tag}-1`, rowHash: '1', profileName: `xl_${tag}`, profileId, sourceId,
        clientUserId: `XL-${tag}-1`, teamId: teamA, serviceLineId: line, status: 'WIP', workOpen: true, lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await prisma.projectExtraTeam.create({ data: { projectId: sharedId, teamId: teamB } });
  newOrderId = (
    await prisma.order.create({
      data: { projectId: sharedId, orderKey: `XL-${tag}-1`, orderNumber: `XL-${tag}-1`, kamStatus: 'WIP', opsStage: 'TODO', priority: 'MEDIUM', startDate: new Date() },
      select: { id: true },
    })
  ).id;
  await prisma.project.update({ where: { id: sharedId }, data: { currentOrderId: newOrderId } });
  await prisma.threadTurn.create({ data: { projectId: sharedId, side: 'OPERATION', since: new Date(), activityAt: new Date() } });
});

afterAll(async () => {
  const projects = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `XL-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `XL-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.threadTurn.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.updateMany({ where: { id: { in: projects } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  if (madeSource) await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
});

type Row = { orderId?: string; projectId?: string; id?: string; extraTeam?: boolean; teamId?: string | null };
const get = async (who: U, path: string, query: Record<string, string> = {}) => {
  const res = await request(app).get(`/api/v1${path}`).query(query).set(auth(who.id));
  return res;
};

describe('ADR 0142: extra team lists and visibility', () => {
  it('Ops desk: the extra Leader sees the new order marked extraTeam; New orders counts it once, for the main team', async () => {
    const a = await get(leadA, '/work/ops-desk', { teamId: teamA });
    const b = await get(leadB, '/work/ops-desk', { teamId: teamB });
    const c = await get(leadC, '/work/ops-desk', { teamId: teamC });
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    const rowA = (a.body.data.newOrders as Row[]).find((o) => o.orderId === newOrderId);
    const rowB = (b.body.data.newOrders as Row[]).find((o) => o.orderId === newOrderId);
    expect(rowA).toBeDefined();
    expect(rowA?.extraTeam).toBeUndefined();
    expect(rowB).toMatchObject({ extraTeam: true, extraTeamId: teamB, teamId: teamA });
    expect((c.body.data.newOrders as Row[]).some((o) => o.orderId === newOrderId)).toBe(false);
    // Unassigned counted once: in A's New orders, not B's (B's own team has nothing else in this file).
    expect(a.body.data.counts.newOrders).toBeGreaterThanOrEqual(1);
    expect(b.body.data.counts.newOrders).toBe(0);
    expect(b.body.data.counts.extraTeamNewOrders).toBe(1);
    // The waiting thread reaches the extra Leader's desk card too (the badge rule).
    expect(b.body.data.counts.waitingOnUs).toBe(1);
    expect(c.body.data.counts.waitingOnUs).toBe(0);
  });

  it('My projects: the extra Leader sees the order, counted under their team', async () => {
    const b = await get(leadB, '/work/my-projects');
    const c = await get(leadC, '/work/my-projects');
    expect(b.status).toBe(200);
    const row = (b.body.data.running as Row[]).find((o) => o.orderId === newOrderId);
    expect(row).toMatchObject({ teamId: teamA, extraTeam: true });
    const teamRow = (b.body.data.teams as { teamId: string; running: number }[]).find((t) => t.teamId === teamB);
    expect(teamRow?.running).toBe(1);
    expect((c.body.data.running as Row[]).some((o) => o.orderId === newOrderId)).toBe(false);
  });

  it('Orders page: the extra Leader lists the order, also under their Team filter; a stranger does not', async () => {
    const b = await get(leadB, '/flow/orders', { q: tag });
    const bf = await get(leadB, '/flow/orders', { q: tag, teamId: teamB });
    const c = await get(leadC, '/flow/orders', { q: tag });
    const cf = await get(leadC, '/flow/orders', { q: tag, teamId: teamB });
    expect([b.status, bf.status, c.status]).toEqual([200, 200, 200]);
    const has = (rows: unknown) => JSON.stringify(rows).includes(newOrderId);
    expect(has(b.body.data)).toBe(true);
    expect(has(bf.body.data)).toBe(true);
    expect(has(c.body.data)).toBe(false);
    expect(cf.status).toBe(403);
    // The Super Admin's service-line filter still lists it once.
    const line1 = await get(admin, '/flow/orders', { q: tag, serviceLineId: line });
    expect((line1.body.data as unknown[]).filter((r) => JSON.stringify(r).includes(newOrderId)).length).toBe(1);
  });

  it('Threads: the extra Leader has the thread in My tickets and acts for Operation in it', async () => {
    const b = await get(leadB, '/work/my-tickets');
    const c = await get(leadC, '/work/my-tickets');
    expect(b.status).toBe(200);
    expect(JSON.stringify(b.body.data)).toContain(sharedId);
    expect(JSON.stringify(c.body.data)).not.toContain(sharedId);
    const stage = await get(leadB, `/work/projects/${sharedId}/work-stage`);
    expect(stage.status).toBe(200);
    expect(stage.body.data.turn.canAct).toBe(true);
    const stranger = await get(leadC, `/work/projects/${sharedId}/work-stage`);
    expect(stranger.status).toBe(404);
  });
});
