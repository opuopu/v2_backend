import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up: the dashboards count an order for every Operation team of its project (open, late, due soon,
// delivered), while the project's value stays with its main team, so no total counts it twice. Real database;
// assertions look only at this file's teams.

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
    data: { employeeId: `XT-${tag}-${name}`, fullName: name, email: `xt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const made: string[] = [];
let admin: U, manager: U, leadA: U, leadB: U;
let sharedId = '';
let line = '', teamA = '', teamB = '', profileId = '', sourceId = '', madeSource = false;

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
let seq = 0;
const project = (teamId: string, valueCents: bigint) => {
  const n = ++seq;
  return prisma.project
    .create({
      data: {
        orderNumber: `XT-${tag}-${n}`, projectKey: `xt-${tag}-${n}|prof`, name: `XT-${tag}-${n}`, rowHash: String(n), profileName: `xt_${tag}`, profileId, sourceId,
        clientUserId: `XT-${tag}-${n}`, teamId, serviceLineId: line, status: 'WIP', valueCents, workOpen: true, lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
    .then((p) => p.id);
};
const order = (projectId: string, teamId: string, over: Record<string, unknown>) =>
  prisma.order.create({
    data: { projectId, orderKey: `XT-${tag}-${++seq}`, kamStatus: 'WIP', deliveredByTeamId: teamId, priority: 'MEDIUM', lastLogAt: new Date(), ...over },
    select: { id: true },
  });

beforeAll(async () => {
  [admin, manager, leadA, leadB] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Manager'), mk('Leada'), mk('Leadb')]);
  line = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  teamA = await unit('Team A', 'TEAM', line);
  teamB = await unit('Team B', 'TEAM', line);
  const salesTeam = await unit('Sales team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: line, position: 'HEAD' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `xt_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  const current = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (current) sourceId = current.id;
  else {
    const month = new Date(Date.UTC(2400 + Math.floor(Math.random() * 500), 0, 1));
    sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName: `xt ${tag}`, isCurrent: true, createdById: admin.id }, select: { id: true } })).id;
    madeSource = true;
  }

  const now = Date.now();
  // The shared project: main team A, extra team B. One late order, one due soon, one delivered this week.
  const shared = await project(teamA, BigInt(50000));
  sharedId = shared;
  await prisma.projectExtraTeam.create({ data: { projectId: shared, teamId: teamB } });
  await order(shared, teamA, { opsStage: 'IN_PROGRESS', deadlineAt: new Date(now - DAY) });
  const soon = await order(shared, teamA, { opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + DAY) });
  const done = await order(shared, teamA, { kamStatus: 'DELIVERED', opsStage: 'DELIVERED', deadlineAt: new Date(now + 2 * DAY) });
  await prisma.project.update({ where: { id: shared }, data: { currentOrderId: soon.id } });
  await prisma.workEvent.create({ data: { projectId: shared, orderId: done.id, type: 'STAGE_CHANGED', meta: { side: 'OPERATION', from: 'QC', to: 'DELIVERED' }, createdAt: new Date(now - HOUR) } });
  // Team A alone: no extra team, so B never sees it.
  await project(teamA, BigInt(10000));
});

afterAll(async () => {
  const projects = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `XT-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `XT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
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
  await prisma.$disconnect();
});

type Row = { teamId: string; openProjects: number; valueCents: number };
type Over = { teamId: string; activeOrders: number; late: number; atRisk: number; qcWaiting: number; week: { delivered: number } };
type Dash = { teams: Row[]; totals: { openProjects: number; valueCents: number }; oversight: { teams: Over[]; totals: { activeOrders: number; late: number; atRisk: number } } };
const dash = async (as: U): Promise<Dash> => {
  const res = await request(app).get('/api/v1/work/dashboard').set(auth(as.id));
  expect(res.status).toBe(200);
  return res.body.data as Dash;
};

describe('team dashboard (GET /work/dashboard)', () => {
  it("the extra team counts the order's work, but not its value", async () => {
    const d = await dash(leadB);
    expect(d.teams.map((t) => t.teamId)).toEqual([teamB]);
    expect(d.teams[0]).toMatchObject({ openProjects: 1, valueCents: 0 });
    expect(d.totals).toMatchObject({ openProjects: 1, valueCents: 0 });
    const b = d.oversight.teams.find((t) => t.teamId === teamB)!;
    expect(b).toMatchObject({ activeOrders: 2, late: 1, atRisk: 1 });
    expect(b.week.delivered).toBe(1);
  });

  it('the main team keeps the value once', async () => {
    const d = await dash(leadA);
    expect(d.teams[0]).toMatchObject({ teamId: teamA, openProjects: 2, valueCents: 60000 });
    const a = d.oversight.teams.find((t) => t.teamId === teamA)!;
    expect(a).toMatchObject({ activeOrders: 2, late: 1, atRisk: 1 });
    expect(a.week.delivered).toBe(1);
  });

  it('totals over both teams count each project and order once', async () => {
    const d = await dash(manager);
    const row = (id: string) => d.teams.find((t) => t.teamId === id);
    expect(row(teamA)).toMatchObject({ openProjects: 2, valueCents: 60000 });
    expect(row(teamB)).toMatchObject({ openProjects: 1, valueCents: 0 });
    expect(d.totals).toMatchObject({ openProjects: 2, valueCents: 60000 });
    expect(d.oversight.totals).toMatchObject({ activeOrders: 2, late: 1, atRisk: 1 });
  });

  it('Super Admin: the shared project value shows only under its main team', async () => {
    const d = await dash(admin);
    const sum = d.teams.filter((t) => t.teamId === teamA || t.teamId === teamB).reduce((n, t) => n + t.valueCents, 0);
    expect(sum).toBe(60000);
  });
});

type Group = { id: string; open: number; overdue: number; delivered: number };
type Overview = { teams: Group[]; openTotal: number; overdue: number; dueSoon: number; counts: { delivered: number } };

describe('Operation dashboard (GET /flow/overview)', () => {
  const overview = async (as: U): Promise<Overview> => {
    const res = await request(app).get('/api/v1/flow/overview').set(auth(as.id));
    expect(res.status).toBe(200);
    return res.body.data as Overview;
  };

  it('the Manager sees the open, overdue and delivered orders under both teams', async () => {
    const d = await overview(manager);
    const g = (id: string) => d.teams.find((t) => t.id === id);
    expect(g(teamA)).toMatchObject({ open: 2, overdue: 1, delivered: 1 });
    expect(g(teamB)).toMatchObject({ open: 2, overdue: 1, delivered: 1 });
  });

  it("the extra team's Lead counts the shared orders once in the totals", async () => {
    for (const lead of [leadA, leadB]) {
      const d = await overview(lead);
      expect(d.openTotal).toBe(2);
      expect(d.overdue).toBe(1);
      expect(d.dueSoon).toBe(1);
      expect(d.counts.delivered).toBe(1);
    }
  });
});

describe('projects list (GET /projects)', () => {
  it("the extra team's Lead sees the shared project, like the main team's Lead", async () => {
    for (const who of [leadA, leadB]) {
      const res = await request(app).get('/api/v1/projects').set(auth(who.id));
      expect(res.status).toBe(200);
      expect(res.body.data.map((r: { id: string }) => r.id)).toContain(sharedId);
    }
  });
});
