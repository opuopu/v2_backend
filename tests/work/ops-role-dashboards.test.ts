import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-327 / ADR 0068 §8: the three Operation dashboards read one scope. A Member sees only their own orders, a Lead
// their team, a Manager every team under their line (and can open each one); nobody reads a team outside that.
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
import { dueSoonOrderWhere, lateOrderWhere } from '../../src/modules/Work/work.late';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `RD-${tag}-${name}`, fullName: name, email: `rd-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let manager: U, otherManager: U, lead: U, lead2: U, farLead: U, rakib: U, sumon: U, nadia: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
let line = '', farLine = '', t1 = '', t2 = '', tFar = '', sourceId = '';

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
type OrderIn = { assigneeId?: string | null; opsStage?: 'TODO' | 'IN_PROGRESS' | 'QC' | 'DELIVERED'; deadlineAt: Date; createdAt?: Date };
const project = async (name: string, teamId: string, o: OrderIn) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `RD-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `rd_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        // ADR 0070: My tickets and its counts read the open threads, so every test project is in the Open tab.
        workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: {
      projectId: id, orderKey: `RD-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: teamId, assigneeId: o.assigneeId ?? null,
      assignedAt: o.assigneeId ? new Date(Date.now() - DAY) : null, opsStage: o.opsStage ?? 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: o.deadlineAt, lastLogAt: new Date(),
      ...(o.createdAt ? { createdAt: o.createdAt } : {}),
    },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
};
const ticket = (name: string, type: 'QC_WAITING' | 'CLIENT_ISSUE' | 'REQUEST_INFO', hoursAgo: number) =>
  prisma.ticket.create({
    data: { projectId: projects[name], orderId: orders[name], type, ownerSide: type === 'REQUEST_INFO' ? 'SALES' : 'OPERATION', openedAt: new Date(Date.now() - hoursAgo * HOUR) },
  });
const stageEvent = (name: string, to: 'DELIVERED' | 'REVISION', at: Date) =>
  prisma.workEvent.create({ data: { projectId: projects[name], orderId: orders[name], type: 'STAGE_CHANGED', meta: { side: 'OPERATION', from: 'QC', to }, createdAt: at } });

beforeAll(async () => {
  [manager, otherManager, lead, lead2, farLead, rakib, sumon, nadia, admin] = await Promise.all([
    mk('Manager'), mk('Othermanager'), mk('Lead'), mk('Leadtwo'), mk('Farlead'), mk('Rakib'), mk('Sumon'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const ops = await dept('OPERATION');
  line = await unit('Ops line', 'SERVICE_LINE', ops);
  farLine = await unit('Far line', 'SERVICE_LINE', ops);
  t1 = await unit('Team one', 'TEAM', line);
  t2 = await unit('Team two', 'TEAM', line);
  tFar = await unit('Team far', 'TEAM', farLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: line, position: 'HEAD' },
      { userId: otherManager.id, unitId: farLine, position: 'HEAD' },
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
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `rd ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  // Team one: a late order and one due soon (Rakib), one in QC for 9 hours (Sumon), one nobody took for 5 hours.
  await project('Late', t1, { assigneeId: rakib.id, deadlineAt: new Date(now - DAY) });
  await project('Soon', t1, { assigneeId: rakib.id, deadlineAt: new Date(now + DAY) });
  await project('Qc', t1, { assigneeId: sumon.id, opsStage: 'QC', deadlineAt: new Date(now + 5 * DAY) });
  await project('Free', t1, { opsStage: 'TODO', deadlineAt: new Date(now + 6 * DAY), createdAt: new Date(now - 5 * HOUR) });
  // Delivered this week: one a day late, one on time. Off the board, so never active or late.
  await project('DoneLate', t1, { assigneeId: rakib.id, opsStage: 'DELIVERED', deadlineAt: new Date(now - 3 * DAY) });
  await project('DoneOk', t1, { assigneeId: rakib.id, opsStage: 'DELIVERED', deadlineAt: new Date(now - DAY) });
  await project('Two', t2, { assigneeId: lead2.id, deadlineAt: new Date(now + 4 * DAY) });
  await project('Far', tFar, { assigneeId: farLead.id, deadlineAt: new Date(now - DAY) });
  await ticket('Qc', 'QC_WAITING', 9);
  await ticket('Soon', 'CLIENT_ISSUE', 13);
  await ticket('Soon', 'REQUEST_INFO', 1);
  await ticket('Far', 'CLIENT_ISSUE', 13);
  // ADR 0070 §6: the count is by thread. Soon has a Client issue open, so it waits on Operation whatever else is open
  // on it; Late's thread waits on Sales (an Operation question nobody in Sales has answered yet).
  await prisma.threadTurn.create({ data: { projectId: projects.Late, side: 'SALES', since: new Date(now - HOUR) } });
  await stageEvent('DoneLate', 'DELIVERED', new Date(now - 2 * DAY));
  await stageEvent('DoneOk', 'DELIVERED', new Date(now - 2 * DAY));
  await stageEvent('DoneOk', 'REVISION', new Date(now - DAY));
  await stageEvent('Far', 'REVISION', new Date(now - DAY));
  await prisma.updateMeeting.createMany({
    data: [
      { projectId: projects.Soon, orderId: orders.Soon, scheduledAt: new Date(now), link: 'https://meet.example.test/soon', createdById: admin.id },
      { projectId: projects.Qc, orderId: orders.Qc, scheduledAt: new Date(now), createdById: admin.id },
      { projectId: projects.Late, orderId: orders.Late, scheduledAt: new Date(now), cancelledAt: new Date(), createdById: admin.id },
    ],
  });
  await prisma.opsOffDay.create({ data: { userId: sumon.id, day: new Date(`${new Date(now + 6 * HOUR).toISOString().slice(0, 10)}T00:00:00.000Z`), setById: lead.id } });
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `RD-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.opsOffDay.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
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

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const nameOf = (projectId: string) => Object.keys(projects).find((k) => projects[k] === projectId) ?? '?';
type Week = { delivered: number; onTimePct: number | null; revisions: number; avgDelayHours: number | null };
type Team = {
  teamId: string; leader: { id: string } | null; leaderAway: boolean; backup: { id: string } | null; warning: string | null; activeOrders: number; late: number; atRisk: number;
  qcWaiting: number; qcOver8h: number; unassignedOver3h: number; escalations: number; people: number; peopleIn: number; week: Week; lastWeek: Week;
};
type Escalation = { id: string; orderId: string; teamId: string; canAnswer: boolean; openedBy: string | null };
type Oversight = { totals: Record<string, number>; teams: Team[]; escalations: Escalation[] };
const oversight = async (as: U): Promise<Oversight> => {
  const res = await get(as, '/work/dashboard');
  expect(res.status).toBe(200);
  return res.body.data.oversight as Oversight;
};
const mine = (o: Oversight) => o.teams.filter((t) => [t1, t2, tFar].includes(t.teamId));

describe('T-327 · Member: own orders only', () => {
  it('lists only the orders assigned to the member, with late and due soon apart', async () => {
    const res = await get(rakib, '/work/my-desk');
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.orders.map((o: { projectId: string }) => nameOf(o.projectId)).sort()).toEqual(['Late', 'Soon']);
    expect(d.counts).toMatchObject({ openOrders: 2, late: 1, dueSoon: 1, waitingOnUs: 1, waitingOnSales: 1 });
    // Sumon's QC order and its tickets are not Rakib's.
    expect(JSON.stringify(d)).not.toContain(orders.Qc);
  });

  it("shows today's meetings of the member's own projects, never a cancelled one or another member's", async () => {
    const d = (await get(rakib, '/work/my-desk')).body.data;
    expect(d.meetingsToday).toHaveLength(1);
    expect(d.meetingsToday[0]).toMatchObject({ projectId: projects.Soon, orderId: orders.Soon, link: 'https://meet.example.test/soon', client: `Soon ${tag}` });
    const other = (await get(sumon, '/work/my-desk')).body.data;
    expect(other.meetingsToday.map((m: { projectId: string }) => m.projectId)).toEqual([projects.Qc]);
  });

  it('has no team view: the dashboard, the desk and the Needs attention list refuse a member', async () => {
    for (const path of ['/work/dashboard', '/work/ops-desk', `/work/ops-desk?teamId=${t1}`, '/work/needs-attention']) {
      const res = await get(rakib, path);
      expect(res.status).toBe(403);
      expect(res.body.data).toBeUndefined();
    }
    expect((await post(rakib, `/work/orders/${orders.Late}/escalate`)).status).toBe(403);
  });
});

describe('T-327 · Lead: their team', () => {
  it('sees one team in the oversight figures, and the same numbers on the desk and the badge', async () => {
    const o = await oversight(lead);
    expect(o.teams.map((t) => t.teamId)).toEqual([t1]);
    const desk = (await get(lead, '/work/ops-desk')).body.data;
    expect(desk.teams).toEqual([t1]);
    expect(desk.counts).toMatchObject({ newOrders: 1, qcWaiting: 1, late: 1 });
    // The desk count and the badge agree: Waiting on us. ADR 0091: no Open tickets list or figure.
    expect(desk).not.toHaveProperty('openTickets');
    expect(o.teams[0]).not.toHaveProperty('openTickets');
    expect((await get(lead, '/work/counts')).body.data.myTickets).toBe(desk.counts.waitingOnUs);
  });

  it('lists the waits of ADR 0068 on Needs attention, and At risk counts that list', async () => {
    const res = await get(lead, '/work/needs-attention');
    expect(res.status).toBe(200);
    const rows = res.body.data.orders as { orderId: string; reasons: { code: string }[] }[];
    const codes = (name: string) => rows.find((r) => r.orderId === orders[name])?.reasons.map((r) => r.code) ?? null;
    expect(codes('Late')).toEqual(['LATE']);
    expect(codes('Soon')).toEqual(['TICKET_UNANSWERED_12H']);
    expect(codes('Free')).toEqual(['UNASSIGNED_3H']);
    expect(codes('Qc')).toEqual(['QC_WAITING_8H']);
    expect(codes('Two')).toBeNull();
    expect(codes('Far')).toBeNull();
    expect((await get(lead, '/work/ops-desk')).body.data.counts.atRisk).toBe(rows.length);
  });

  it("cannot open another team's desk or list, on their line or another", async () => {
    for (const team of [t2, tFar]) {
      expect((await get(lead, `/work/ops-desk?teamId=${team}`)).status).toBe(403);
      expect((await get(lead, `/work/needs-attention?teamId=${team}`)).status).toBe(403);
    }
    expect((await post(lead, `/work/orders/${orders.Two}/escalate`)).status).toBe(403);
    expect((await post(lead, `/work/orders/${orders.Far}/escalate`)).status).toBe(403);
  });
});

describe('T-327 · Manager: every team under the line', () => {
  it('gets a row for each team under the line and none from another line', async () => {
    const o = await oversight(manager);
    expect(o.teams.map((t) => t.teamId).sort()).toEqual([t1, t2].sort());
    const one = o.teams.find((t) => t.teamId === t1)!;
    expect(one).toMatchObject({ activeOrders: 4, late: 1, atRisk: 1, qcWaiting: 1, qcOver8h: 1, unassignedOver3h: 1, escalations: 0 });
    expect(one).toMatchObject({ leader: { id: lead.id }, leaderAway: false, backup: null, warning: 'No backup set', people: 3, peopleIn: 2 });
    expect(one.week).toEqual({ delivered: 2, onTimePct: 50, revisions: 1, avgDelayHours: 24 });
    expect(one.lastWeek).toEqual({ delivered: 0, onTimePct: null, revisions: 0, avgDelayHours: null });
    const two = o.teams.find((t) => t.teamId === t2)!;
    expect(two).toMatchObject({ activeOrders: 1, late: 0, atRisk: 0, qcWaiting: 0, unassignedOver3h: 0, leader: { id: lead2.id } });
    expect(o.totals).toMatchObject({ activeOrders: 5, late: 1, atRisk: 1, qcOver8h: 1, unassignedOver3h: 1 });
    expect(JSON.stringify(o)).not.toContain(tFar);
  });

  it('ADR 0094: counts each team\'s open threads waiting on Operation and on Sales, with totals', async () => {
    const o = await oversight(manager);
    // Soon has an open Client issue (waits on Operation); Late's thread waits on Sales.
    expect(o.teams.find((t) => t.teamId === t1)).toMatchObject({ waitingOnOps: 1, waitingOnSales: 1 });
    expect(o.teams.find((t) => t.teamId === t2)).toMatchObject({ waitingOnOps: 0, waitingOnSales: 0 });
    expect(o.totals).toMatchObject({ waitingOnOps: 1, waitingOnSales: 1 });
    // Far's Client issue is on another line: not counted.
    expect((await oversight(otherManager)).totals).toMatchObject({ waitingOnOps: 1, waitingOnSales: 0 });
  });

  it('can open each team under the line as its Lead view, and no team of another line', async () => {
    for (const team of [t1, t2]) {
      const desk = await get(manager, `/work/ops-desk?teamId=${team}`);
      expect(desk.status).toBe(200);
      expect(desk.body.data.teams).toEqual([team]);
      expect((await get(manager, `/work/needs-attention?teamId=${team}`)).status).toBe(200);
    }
    expect((await get(manager, `/work/ops-desk?teamId=${tFar}`)).status).toBe(403);
    expect((await get(manager, `/work/needs-attention?teamId=${tFar}`)).status).toBe(403);
    // The other line's Manager sees only their own team.
    expect(mine(await oversight(otherManager)).map((t) => t.teamId)).toEqual([tFar]);
    expect((await get(otherManager, `/work/ops-desk?teamId=${t1}`)).status).toBe(403);
  });

  it("puts a Lead's escalation in the Manager's box; only the Manager may answer it", async () => {
    const sent = await post(lead, `/work/orders/${orders.Late}/escalate`, { note: 'Client is waiting' });
    expect(sent.status).toBe(201);
    const o = await oversight(manager);
    expect(o.totals.escalations).toBe(1);
    expect(o.teams.find((t) => t.teamId === t1)!.escalations).toBe(1);
    expect(o.escalations).toHaveLength(1);
    expect(o.escalations[0]).toMatchObject({ id: sent.body.data.ticketId, orderId: orders.Late, teamId: t1, canAnswer: true, openedBy: 'Lead' });
    // The Lead sees it as sent, and cannot close it; the other line never sees it.
    const own = await oversight(lead);
    expect(own.escalations.map((e) => e.canAnswer)).toEqual([false]);
    expect((await oversight(otherManager)).escalations).toEqual([]);
    expect((await post(lead, `/tickets/${sent.body.data.ticketId}/resolve`)).status).toBe(403);
    expect((await post(otherManager, `/tickets/${sent.body.data.ticketId}/resolve`)).status).not.toBe(200);
    expect((await post(manager, `/tickets/${sent.body.data.ticketId}/resolve`)).status).toBe(200);
    expect((await oversight(manager)).escalations).toEqual([]);
  });

  it('gives Sales and a signed-out caller nothing', async () => {
    expect((await get(nadia, '/work/dashboard')).status).toBe(403);
    expect((await get(nadia, '/work/my-desk')).status).toBe(403);
    expect((await request(app).get('/api/v1/work/dashboard')).status).toBe(401);
  });
});

describe('ADR 0068 §2 · one Late rule: the internal deadline first', () => {
  // The sheet deadline is three days ahead, but the internal deadline passed two hours ago: late everywhere.
  beforeAll(async () => {
    await project('Inner', t1, { assigneeId: sumon.id, deadlineAt: new Date(Date.now() + 3 * DAY) });
    await prisma.order.update({ where: { id: orders.Inner }, data: { internalDeadlineAt: new Date(Date.now() - 2 * HOUR) } });
    // The other way round: the sheet deadline passed, the internal one is tomorrow: due soon, not late.
    await project('Moved', t1, { assigneeId: sumon.id, deadlineAt: new Date(Date.now() - DAY) });
    await prisma.order.update({ where: { id: orders.Moved }, data: { internalDeadlineAt: new Date(Date.now() + DAY) } });
    await ticket('Inner', 'CLIENT_ISSUE', 1);
  });

  it('counts it late for the member, on the card, in the thread header and in My tickets', async () => {
    const d = (await get(sumon, '/work/my-desk')).body.data;
    expect(d.counts).toMatchObject({ openOrders: 3, late: 1, dueSoon: 1 });
    const card = (name: string) => d.orders.find((o: { orderId: string }) => o.orderId === orders[name]);
    expect(card('Inner').lateMinutes).toBeGreaterThanOrEqual(120);
    expect(card('Inner').deadlineText).toBe('Late by 2 h');
    expect(card('Moved').lateMinutes).toBeNull();
    const header = (await get(sumon, `/work/projects/${projects.Inner}/work-stage`)).body.data;
    expect(header.workStage.late).toBe(true);
    // ADR 0070 §9: My tickets has no Late filter any more; each row carries the same Late flag. ADR 0073: the list
    // holds only what waits on the member, so both threads wait on Operation for this check.
    const waiting = [projects.Inner, projects.Moved];
    const had = await prisma.threadTurn.findMany({ where: { projectId: { in: waiting } } });
    for (const projectId of waiting) await prisma.threadTurn.upsert({ where: { projectId }, create: { projectId, side: 'OPERATION', since: new Date() }, update: { side: 'OPERATION', since: new Date() } });
    const list = await get(sumon, '/work/my-tickets');
    await prisma.threadTurn.deleteMany({ where: { projectId: { in: waiting } } });
    if (had.length) await prisma.threadTurn.createMany({ data: had });
    expect(list.status).toBe(200);
    const rowOf = (name: string) => (list.body.data.rows as { orderId: string; late: boolean }[]).find((r) => r.orderId === orders[name]);
    expect(rowOf('Inner')?.late).toBe(true);
    expect(rowOf('Moved')?.late).toBe(false);
  });

  it('counts it late for the Lead and the Manager, and the where clause agrees with the row check', async () => {
    const rows = (await get(lead, '/work/needs-attention')).body.data.orders as { orderId: string; reasons: { code: string }[] }[];
    const codes = (name: string) => rows.find((r) => r.orderId === orders[name])?.reasons.map((r) => r.code) ?? null;
    expect(codes('Inner')).toEqual(['LATE']);
    expect(codes('Moved')).toBeNull();
    const one = (await oversight(manager)).teams.find((t) => t.teamId === t1)!;
    // Late: the first late order and this one. At risk: the first due-soon order and the moved one.
    expect(one).toMatchObject({ late: 2, atRisk: 2 });
    const now = new Date();
    const inTeam = { deliveredByTeamId: t1 };
    const lateIds = (await prisma.order.findMany({ where: { ...inTeam, ...lateOrderWhere(now) }, select: { id: true } })).map((o) => o.id).sort();
    const soonIds = (await prisma.order.findMany({ where: { ...inTeam, ...dueSoonOrderWhere(now) }, select: { id: true } })).map((o) => o.id).sort();
    expect(lateIds).toEqual([orders.Late, orders.Inner].sort());
    expect(soonIds).toEqual([orders.Soon, orders.Moved].sort());
    expect(lateIds).toHaveLength(one.late);
    expect(soonIds).toHaveLength(one.atRisk);
  });
});

describe('T-327 · Activity badge: urgent notices only', () => {
  it('counts only the unread urgent notices of the caller, and lists them apart', async () => {
    await prisma.notification.createMany({
      data: [
        { recipientId: rakib.id, type: 'TICKET_ESCALATED', payload: {} },
        { recipientId: rakib.id, type: 'DEADLINE_2H', payload: {}, readAt: new Date() },
        { recipientId: rakib.id, type: 'WORK_QUICK_UPDATE', payload: {} },
        { recipientId: rakib.id, type: 'ORDER_ASSIGNED', payload: {} },
        { recipientId: sumon.id, type: 'TICKET_ESCALATED', payload: {} },
      ],
    });
    expect((await get(rakib, '/notifications/urgent-count')).body.data).toEqual({ count: 1 });
    expect((await get(rakib, '/notifications/unread-count')).body.data).toEqual({ count: 3 });
    const urgent = (await get(rakib, '/notifications?filter=urgent')).body.data.map((r: { type: string }) => r.type).sort();
    expect(urgent).toEqual(['DEADLINE_2H', 'TICKET_ESCALATED']);
    expect((await get(nadia, '/notifications/urgent-count')).body.data).toEqual({ count: 0 });
    expect((await request(app).get('/api/v1/notifications/urgent-count')).status).toBe(401);
  });
});
