import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-335: GET /work/my-projects. A Member reads only their own orders and Maintenance projects, a Lead their team,
// a Manager every team under their line; nobody reads a team outside that, and every count equals its rows.
// Real database; assertions look only at this file's teams and orders.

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
import { isLateOrder } from '../../src/modules/Work/work.late';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MP-${tag}-${name}`, fullName: name, email: `mp-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let manager: U, lead: U, lead2: U, farLead: U, rakib: U, sumon: U, nadia: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
let t1 = '', t2 = '', tFar = '', sourceId = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
type Stage = 'TODO' | 'IN_PROGRESS' | 'QC' | 'DELIVERED' | 'DONE';
type OrderIn = { assigneeId?: string | null; opsStage?: Stage; deadlineAt?: Date; internalDeadlineAt?: Date; lastLogAt?: Date | null; priority?: 'MEDIUM' | 'HIGH'; kamStatus?: 'WIP' | 'CANCELLED' };
const project = async (name: string, teamId: string, o: OrderIn | null, status: 'WIP' | 'MAINTENANCE' = 'WIP') => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `MP-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `mp_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  if (!o) return;
  const order = await prisma.order.create({
    data: {
      projectId: id, orderKey: `MP-${tag}-${name}`, orderNumber: name, kamStatus: o.kamStatus ?? 'WIP', deliveredByTeamId: teamId, assigneeId: o.assigneeId ?? null,
      assignedAt: o.assigneeId ? new Date(Date.now() - DAY) : null, opsStage: o.opsStage ?? 'IN_PROGRESS', priority: o.priority ?? 'MEDIUM',
      deadlineAt: o.deadlineAt ?? new Date(Date.now() + 5 * DAY), internalDeadlineAt: o.internalDeadlineAt ?? null, lastLogAt: o.lastLogAt === undefined ? new Date() : o.lastLogAt,
    },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
};
const delivered = (name: string, at: Date) =>
  prisma.workEvent.create({ data: { projectId: projects[name], orderId: orders[name], type: 'STAGE_CHANGED', meta: { side: 'OPERATION', from: 'QC', to: 'DELIVERED' }, createdAt: at } });

type Row = { projectId: string; orderId: string | null; teamId: string | null };
type Reply = {
  role: string;
  counts: { running: number; late: number; maintenance: number; delivered: number };
  teams: { teamId: string; teamName: string; running: number; late: number; maintenance: number; delivered: number }[];
  running: (Row & { late: boolean; lateMinutes: number | null; assignee: { id: string; name: string } | null; mine: boolean; helper: boolean; noLogToday: boolean; priority: string; stage: string })[];
  maintenance: (Row & { unassigned: boolean; assignees: { id: string; name: string }[]; lastWorkAt: string | null; canAssign: boolean })[];
  delivered: (Row & { deliveredAt: string })[];
};
const read = async (who: U, query = ''): Promise<Reply> => {
  const res = await request(app).get(`/api/v1/work/my-projects${query}`).set(auth(who.id));
  expect(res.status).toBe(200);
  return res.body.data as Reply;
};
const mine = new Set<string>();
const names = (rows: Row[]) =>
  rows
    .filter((r) => mine.has(r.projectId))
    .map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId))
    .sort();
const countsMatch = (d: Reply) => {
  expect(d.counts).toMatchObject({ running: d.running.length, late: d.running.filter((r) => r.late).length, maintenance: d.maintenance.length, delivered: d.delivered.length });
  for (const t of d.teams) {
    const of = <T extends Row>(rows: T[]) => rows.filter((r) => r.teamId === t.teamId);
    expect({ running: t.running, late: t.late, maintenance: t.maintenance, delivered: t.delivered }).toEqual({
      running: of(d.running).length,
      late: of(d.running).filter((r) => r.late).length,
      maintenance: of(d.maintenance).length,
      delivered: of(d.delivered).length,
    });
  }
};

beforeAll(async () => {
  [manager, lead, lead2, farLead, rakib, sumon, nadia, admin] = await Promise.all([
    mk('Manager'), mk('Lead'), mk('Leadtwo'), mk('Farlead'), mk('Rakib'), mk('Sumon'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const ops = await dept('OPERATION');
  const line = await unit('Ops line', 'SERVICE_LINE', ops);
  const farLine = await unit('Far line', 'SERVICE_LINE', ops);
  t1 = await unit('Team one', 'TEAM', line);
  t2 = await unit('Team two', 'TEAM', line);
  tFar = await unit('Team far', 'TEAM', farLine);
  const salesTeam = await unit('Sales Team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: line, position: 'HEAD' },
      { userId: lead.id, unitId: t1, position: 'HEAD' },
      { userId: rakib.id, unitId: t1 },
      { userId: sumon.id, unitId: t1 },
      { userId: lead2.id, unitId: t2, position: 'HEAD' },
      { userId: farLead.id, unitId: tFar, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mp ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  // Team one, running: Rakib has a late order, one late only by its internal deadline and a High one with no log
  // today; Sumon has one; one has nobody.
  await project('Late', t1, { assigneeId: rakib.id, deadlineAt: new Date(now - 2 * DAY) });
  await project('Inner', t1, { assigneeId: rakib.id, deadlineAt: new Date(now + 3 * DAY), internalDeadlineAt: new Date(now - HOUR) });
  await project('High', t1, { assigneeId: rakib.id, priority: 'HIGH', lastLogAt: null });
  await project('Sumons', t1, { assigneeId: sumon.id });
  await project('Free', t1, { opsStage: 'TODO' });
  // Sumon helps on Sumon's-not: an order of Rakib's that Sumon was added to.
  await prisma.projectHelper.create({ data: { projectId: projects.High, userId: sumon.id, addedById: lead.id } });
  // Team one, delivered: one inside the window, one too old, one cancelled, one delivered and then reopened.
  await project('Done', t1, { assigneeId: rakib.id, opsStage: 'DELIVERED' });
  await project('Old', t1, { assigneeId: rakib.id, opsStage: 'DELIVERED' });
  await project('Cancelled', t1, { assigneeId: rakib.id, opsStage: 'DONE', kamStatus: 'CANCELLED' });
  await project('Revised', t1, { assigneeId: rakib.id, opsStage: 'IN_PROGRESS' });
  await delivered('Done', new Date(now - 3 * DAY));
  await delivered('Done', new Date(now - 2 * DAY));
  await delivered('Old', new Date(now - 40 * DAY));
  await delivered('Cancelled', new Date(now - DAY));
  await delivered('Revised', new Date(now - DAY));
  // Team one, maintenance: one nobody has, one Rakib was added to (with a work update two days ago), one with an order of Sumon's.
  await project('MaintFree', t1, null, 'MAINTENANCE');
  await project('MaintRakib', t1, null, 'MAINTENANCE');
  await project('MaintSumon', t1, { assigneeId: sumon.id, lastLogAt: new Date(now - 5 * DAY) }, 'MAINTENANCE');
  await prisma.projectHelper.create({ data: { projectId: projects.MaintRakib, userId: rakib.id, addedById: lead.id } });
  await prisma.workItem.create({ data: { projectId: projects.MaintRakib, kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: 'checked', status: 'NEW', createdById: rakib.id, createdAt: new Date(now - 2 * DAY) } });
  // Team two (same line) and a team of another line.
  await project('Two', t2, { assigneeId: lead2.id, deadlineAt: new Date(now - DAY) });
  await project('MaintTwo', t2, null, 'MAINTENANCE');
  await project('Far', tFar, { assigneeId: farLead.id, deadlineAt: new Date(now - DAY) });
  await project('MaintFar', tFar, null, 'MAINTENANCE');
  for (const id of Object.values(projects)) mine.add(id);
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MP-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('GET /work/my-projects: a Member', () => {
  it('reads only their own orders, and Maintenance projects only after they are assigned', async () => {
    const d = await read(rakib);
    expect(d.role).toBe('MEMBER');
    expect(d.teams).toEqual([]);
    expect(names(d.running)).toEqual(['High', 'Inner', 'Late', 'Revised']);
    expect(names(d.maintenance)).toEqual(['MaintRakib']);
    expect(names(d.delivered)).toEqual(['Done']);
    expect(d.running.every((r) => r.assignee?.id === rakib.id && r.mine && !r.helper)).toBe(true);
    expect(d.maintenance[0].canAssign).toBe(false);
    countsMatch(d);
  });

  it('shows a helper project as a helper row and never another member’s own order', async () => {
    const d = await read(sumon);
    expect(names(d.running)).toEqual(['High', 'Sumons']);
    expect(d.running.find((r) => r.projectId === projects.High)).toMatchObject({ helper: true, mine: false });
    expect(names(d.maintenance)).toEqual(['MaintSumon']);
    expect(d.delivered).toEqual([]);
    countsMatch(d);
  });

  it('cannot widen the answer with a team id, and Sales is refused', async () => {
    for (const q of [`?teamId=${t1}`, `?teamId=${t2}`, '?teamId=nope']) {
      const res = await request(app).get(`/api/v1/work/my-projects${q}`).set(auth(rakib.id));
      expect(res.status).toBe(403);
    }
    const sales = await request(app).get('/api/v1/work/my-projects').set(auth(nadia.id));
    expect(sales.status).toBe(403);
    expect(sales.body.message).toBe('My projects is for the Operation team.');
    expect((await request(app).get('/api/v1/work/my-projects')).status).toBe(401);
  });
});

describe('GET /work/my-projects: Late, logs and the delivered list', () => {
  it('uses the one Late rule, internal deadline included', async () => {
    const d = await read(rakib);
    const late = d.running.filter((r) => r.late).map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId)).sort();
    expect(late).toEqual(['Inner', 'Late']);
    const rows = await prisma.order.findMany({ where: { id: { in: d.running.map((r) => r.orderId as string) } }, select: { id: true, internalDeadlineAt: true, deadlineAt: true, opsStage: true } });
    for (const o of rows) expect(d.running.find((r) => r.orderId === o.id)?.late).toBe(isLateOrder(o, new Date()));
    expect(d.running.find((r) => r.projectId === projects.Late)?.lateMinutes).toBeGreaterThan(24 * 60);
    expect(d.running.find((r) => r.projectId === projects.High)).toMatchObject({ late: false, lateMinutes: null, noLogToday: true, priority: 'HIGH' });
    // High priority comes first.
    expect(d.running[0].projectId).toBe(projects.High);
  });

  it('lists a delivery once with its newest date, and leaves out old, cancelled and reopened orders', async () => {
    const d = await read(lead);
    expect(names(d.delivered)).toEqual(['Done']);
    const at = Date.now() - Date.parse(d.delivered[0].deliveredAt);
    expect(at).toBeGreaterThan(1.9 * DAY);
    expect(at).toBeLessThan(2.1 * DAY);
    expect(names(d.running)).toContain('Revised');
  });
});

describe('GET /work/my-projects: a Lead', () => {
  it('reads the whole team with the assignee on each row, and nothing of another team', async () => {
    const d = await read(lead);
    expect(d.role).toBe('LEAD');
    expect(d.teams.map((t) => t.teamId)).toEqual([t1]);
    expect(names(d.running)).toEqual(['Free', 'High', 'Inner', 'Late', 'Revised', 'Sumons']);
    expect(d.running.find((r) => r.projectId === projects.Sumons)?.assignee).toEqual({ id: sumon.id, name: 'Sumon' });
    expect(d.running.find((r) => r.projectId === projects.Free)?.assignee).toBeNull();
    expect(d.running.every((r) => r.teamId === t1)).toBe(true);
    countsMatch(d);
    expect(d.teams[0]).toMatchObject({ running: 6, late: 2, maintenance: 3, delivered: 1 });
  });

  it('puts unassigned Maintenance projects first, with who has the others and when they last worked', async () => {
    const d = await read(lead);
    expect(d.maintenance.map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId))).toEqual(['MaintFree', 'MaintSumon', 'MaintRakib']);
    expect(d.maintenance[0]).toMatchObject({ unassigned: true, assignees: [], lastWorkAt: null, canAssign: true, orderId: null });
    expect(d.maintenance[1]).toMatchObject({ unassigned: false, assignees: [{ id: sumon.id, name: 'Sumon' }], orderId: orders.MaintSumon });
    expect(d.maintenance[2].assignees).toEqual([{ id: rakib.id, name: 'Rakib' }]);
    const ago = Date.now() - Date.parse(d.maintenance[2].lastWorkAt as string);
    expect(ago).toBeGreaterThan(1.9 * DAY);
    expect(ago).toBeLessThan(2.1 * DAY);
    // A Maintenance project's order is not a running order.
    expect(names(d.running)).not.toContain('MaintSumon');
  });

  it('is refused another team, same line or not', async () => {
    for (const team of [t2, tFar]) expect((await request(app).get(`/api/v1/work/my-projects?teamId=${team}`).set(auth(lead.id))).status).toBe(403);
    expect(names((await read(lead, `?teamId=${t1}`)).running)).toHaveLength(6);
  });
});

describe('GET /work/my-projects: a Manager', () => {
  it('reads every team under the line, one count row per team, and no team of another line', async () => {
    const d = await read(manager);
    expect(d.role).toBe('MANAGER');
    expect(d.teams.map((t) => t.teamId).sort()).toEqual([t1, t2].sort());
    expect(names(d.running)).toEqual(['Free', 'High', 'Inner', 'Late', 'Revised', 'Sumons', 'Two']);
    expect(names(d.maintenance)).toEqual(['MaintFree', 'MaintRakib', 'MaintSumon', 'MaintTwo']);
    expect([...d.running, ...d.maintenance, ...d.delivered].some((r) => r.teamId === tFar)).toBe(false);
    countsMatch(d);
    expect(d.teams.find((t) => t.teamId === t2)).toMatchObject({ running: 1, late: 1, maintenance: 1, delivered: 0 });
  });

  it('narrows to one of their teams and is refused a team of another line', async () => {
    const one = await read(manager, `?teamId=${t2}`);
    expect(names(one.running)).toEqual(['Two']);
    expect(one.teams.map((t) => t.teamId)).toEqual([t2]);
    countsMatch(one);
    expect((await request(app).get(`/api/v1/work/my-projects?teamId=${tFar}`).set(auth(manager.id))).status).toBe(403);
  });
});
