import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-323: My dashboard of an Operation member (GET /work/my-desk). A member reads only their own orders and tickets,
// a member of another team sees nothing of this team, and the Lead's routes and actions stay refused.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => true }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MD-${tag}-${name}`, fullName: name, email: `md-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let imran: U, rakib: U, sumon: U, otherHead: U, otherMember: U, nadia: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const tickets: Record<string, string> = {};
let crafters = '';
let otherOps = '';
let opsLine = '';
let sourceId = '';
let meetingAt = '';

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
type OrderIn = { assigneeId: string; opsStage?: 'IN_PROGRESS' | 'QC'; deadlineAt: Date };
const project = async (name: string, teamId: string, o: OrderIn) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `MD-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `md_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: {
      projectId: id, orderKey: `MD-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: teamId, assigneeId: o.assigneeId,
      assignedAt: new Date(Date.now() - DAY), opsStage: o.opsStage ?? 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: o.deadlineAt, lastLogAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
};
const ticket = async (key: string, name: string, type: 'NO_DAILY_LOG' | 'QC_WAITING' | 'REQUEST_INFO' | 'CLIENT_ISSUE') => {
  const t = await prisma.ticket.create({
    data: { projectId: projects[name], orderId: orders[name], type, ownerSide: type === 'REQUEST_INFO' ? 'SALES' : 'OPERATION', openedAt: new Date(Date.now() - 2 * HOUR) },
    select: { id: true },
  });
  tickets[key] = t.id;
};
/** ADR 0070: whose turn a project thread is on. */
const turn = (name: string, side: 'OPERATION' | 'SALES') =>
  prisma.threadTurn.create({ data: { projectId: projects[name], side, since: new Date(Date.now() - HOUR) } });
const issue = (name: string, teamId: string, status: 'OPEN' | 'RESOLVED') =>
  prisma.issueEntry.create({
    data: { orderNumber: `MD-${tag}-${name}`, projectId: projects[name], clientName: name, summary: 'Client is unhappy', status, serviceLineId: opsLine, teamId, createdById: admin.id },
  });

beforeAll(async () => {
  [imran, rakib, sumon, otherHead, otherMember, nadia, admin] = await Promise.all([
    mk('Imran'), mk('Rakib'), mk('Sumon'), mk('Otherhead'), mk('Othermember'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rakib.id, unitId: crafters },
      { userId: sumon.id, unitId: crafters },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: otherMember.id, unitId: otherOps },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `md ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  await project('Mine', crafters, { assigneeId: rakib.id, deadlineAt: new Date(now + DAY) });
  await project('Far', crafters, { assigneeId: rakib.id, opsStage: 'QC', deadlineAt: new Date(now + 5 * DAY) });
  await project('Help', crafters, { assigneeId: sumon.id, deadlineAt: new Date(now + 3 * DAY) });
  await project('Sumon', crafters, { assigneeId: sumon.id, deadlineAt: new Date(now - 2 * HOUR) });
  await project('Other', otherOps, { assigneeId: otherMember.id, deadlineAt: new Date(now + HOUR) });
  await prisma.projectHelper.create({ data: { projectId: projects.Help, userId: rakib.id, addedById: imran.id } });
  await ticket('mine', 'Mine', 'NO_DAILY_LOG');
  await ticket('mineSales', 'Mine', 'REQUEST_INFO');
  await ticket('farQc', 'Far', 'QC_WAITING');
  await ticket('help', 'Help', 'NO_DAILY_LOG');
  await ticket('sumon', 'Sumon', 'NO_DAILY_LOG');
  await ticket('other', 'Other', 'NO_DAILY_LOG');
  await ticket('mineIssue', 'Mine', 'CLIENT_ISSUE');
  // T-333 / ADR 0070 §6: the lists are threads now. The reminders and the Request info ticket above are never rows;
  // a thread waits on a side through its turn, or on Operation while a Client issue is open (Mine).
  await turn('Far', 'SALES');
  await turn('Help', 'SALES');
  await turn('Sumon', 'OPERATION');
  await turn('Other', 'OPERATION');
  const later = new Date(now + 3 * HOUR);
  await prisma.updateMeeting.createMany({
    data: [
      { projectId: projects.Mine, orderId: orders.Mine, scheduledAt: new Date(now + DAY), createdById: admin.id },
      { projectId: projects.Mine, orderId: orders.Mine, scheduledAt: later, createdById: admin.id },
      { projectId: projects.Mine, orderId: orders.Mine, scheduledAt: new Date(now - DAY), createdById: admin.id },
      { projectId: projects.Far, orderId: orders.Far, scheduledAt: later, cancelledAt: new Date(), createdById: admin.id },
      { projectId: projects.Sumon, orderId: orders.Sumon, scheduledAt: later, createdById: admin.id },
    ],
  });
  meetingAt = later.toISOString();
  await issue('Mine', crafters, 'OPEN');
  await issue('Mine', crafters, 'RESOLVED');
  await issue('Sumon', crafters, 'OPEN');
  await issue('Other', otherOps, 'OPEN');
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MD-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
type Row = { orderId: string | null; projectId: string; helper?: boolean };
type Tk = { id: string };
const names = (rows: Row[]) =>
  rows
    .map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId) ?? '?')
    .sort();
const ticketIds = (rows: Tk[]) => rows.map((t) => t.id).sort();

describe('T-323 · My dashboard of an Operation member', () => {
  it('gives a member only their own orders, tickets and counts', async () => {
    const res = await get(rakib, '/work/my-desk');
    expect(res.status).toBe(200);
    const d = res.body.data;
    // Assigned to Rakib (Mine, Far) and the project he helps on (Help). Never Sumon's own order or the other team's.
    expect(names(d.orders)).toEqual(['Far', 'Help', 'Mine']);
    expect(d.orders.find((o: Row) => o.projectId === projects.Help).helper).toBe(true);
    expect(d.orders.find((o: Row) => o.projectId === projects.Mine)).toMatchObject({ orderId: orders.Mine, stage: 'IN_PROGRESS', priority: 'MEDIUM', helper: false });
    // ADR 0070 §6: his threads waiting on Operation, on orders assigned to him: Mine, through its open Client issue.
    // Reminders (No daily log, QC waiting) are never rows; not the thread he only helps on, not Sumon's, not the other team's.
    expect(ticketIds(d.tickets)).toEqual([tickets.mineIssue]);
    // A Client issue is a real ticket and his to resolve.
    expect(d.tickets[0]).toMatchObject({ projectId: projects.Mine, orderId: orders.Mine, orderNumber: 'Mine', type: 'CLIENT_ISSUE', canResolve: true });
    // A plain thread row is a project, not a ticket: nothing to resolve.
    expect(d.waitingOnSalesTickets).toHaveLength(1);
    expect(d.waitingOnSalesTickets[0]).toMatchObject({ id: projects.Far, projectId: projects.Far, type: 'THREAD', canResolve: false });
    // The next meeting that is not cancelled and has not passed; none on the other rows.
    expect(d.orders.find((o: Row) => o.projectId === projects.Mine)).toMatchObject({ meetingAt, profileName: `md_${tag}` });
    expect(d.orders.find((o: Row) => o.projectId === projects.Far).meetingAt).toBeNull();
    expect(d.orders.find((o: Row) => o.projectId === projects.Help).meetingAt).toBeNull();
    // Mine is due tomorrow; Far (5 days) and Help (3 days) are not inside 2 days. One running issue on his projects.
    // Far's turn is on Sales: the Waiting on Sales bucket.
    expect(d.counts).toEqual({ openOrders: 3, late: 0, dueSoon: 1, openTickets: 1, waitingOnUs: 1, waitingOnSales: 1, runningIssues: 1 });
    // The orders are the My tasks list itself, with the profile and the next meeting added.
    const tasks = await get(rakib, '/work/my-tasks');
    expect(d.orders.map(({ profileName: _p, meetingAt: _m, ...rest }: Record<string, unknown>) => rest)).toEqual(tasks.body.data.tasks);
  });

  it('ignores any user or team named in the request', async () => {
    const plain = await get(rakib, '/work/my-desk');
    const res = await get(rakib, `/work/my-desk?userId=${sumon.id}&assigneeId=${sumon.id}&teamId=${otherOps}`);
    expect(res.status).toBe(200);
    expect(names(res.body.data.orders)).toEqual(['Far', 'Help', 'Mine']);
    expect(ticketIds(res.body.data.tickets)).toEqual([tickets.mineIssue]);
    expect(res.body.data.counts).toEqual(plain.body.data.counts);
  });

  it('gives a teammate their own lists, not the first member’s', async () => {
    const d = (await get(sumon, '/work/my-desk')).body.data;
    expect(names(d.orders)).toEqual(['Help', 'Sumon']);
    // His own threads: Sumon waits on Operation; Help (his order) waits on Sales.
    expect(ticketIds(d.tickets)).toEqual([projects.Sumon]);
    expect(ticketIds(d.waitingOnSalesTickets)).toEqual([projects.Help]);
    // T-325: Sumon's order is already late, so it is late and never due soon; Help is 3 days away.
    expect(d.counts).toEqual({ openOrders: 2, late: 1, dueSoon: 0, openTickets: 1, waitingOnUs: 1, waitingOnSales: 1, runningIssues: 1 });
  });

  it('shows a member of another team nothing of this team', async () => {
    const res = await get(otherMember, '/work/my-desk');
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(names(d.orders)).toEqual(['Other']);
    expect(ticketIds(d.tickets)).toEqual([projects.Other]);
    expect(d.counts).toEqual({ openOrders: 1, late: 0, dueSoon: 1, openTickets: 1, waitingOnUs: 1, waitingOnSales: 0, runningIssues: 1 });
    const text = JSON.stringify(d);
    for (const name of ['Mine', 'Far', 'Help', 'Sumon']) {
      expect(text).not.toContain(projects[name]);
      expect(text).not.toContain(orders[name]);
    }
  });

  it('gives a Lead with no orders of their own no orders, and the team’s tickets (T-325 scope)', async () => {
    const d = (await get(imran, '/work/my-desk')).body.data;
    expect(d.orders).toEqual([]);
    // ADR 0070 §10: a Lead's threads are their team's (the board rule); never the other team's. Reminders are no rows.
    expect(ticketIds(d.tickets)).toEqual([tickets.mineIssue, projects.Sumon].sort());
    expect(ticketIds(d.waitingOnSalesTickets)).toEqual([projects.Far, projects.Help].sort());
    expect(d.counts).toEqual({ openOrders: 0, late: 0, dueSoon: 0, openTickets: 2, waitingOnUs: 2, waitingOnSales: 2, runningIssues: 0 });
  });

  it('refuses people outside the Operation team and people who are not logged in', async () => {
    const sales = await get(nadia, '/work/my-desk');
    expect(sales.status).toBe(403);
    expect(sales.body.data ?? null).toBeNull();
    expect((await request(app).get('/api/v1/work/my-desk')).status).toBe(401);
  });

  it('tells the screen a member has My dashboard but not the Lead desk', async () => {
    const member = (await get(rakib, '/auth/me/access')).body.data.capabilities;
    expect(member).toMatchObject({ isOpsMember: true, canUseOpsDesk: false });
    const lead = (await get(imran, '/auth/me/access')).body.data.capabilities;
    expect(lead).toMatchObject({ isOpsMember: true, canUseOpsDesk: true });
    const sales = (await get(nadia, '/auth/me/access')).body.data.capabilities;
    expect(sales).toMatchObject({ isOpsMember: false, canUseOpsDesk: false });
  });
});

describe('T-323 · the Lead’s desk stays closed to a member', () => {
  it('answers 403 on the Lead’s lists', async () => {
    for (const path of ['/work/ops-desk', `/work/ops-desk?teamId=${crafters}`, '/work/board', '/work/qc', '/work/needs-attention', '/work/dashboard']) {
      const res = await get(rakib, path);
      expect(res.status, path).toBe(403);
      expect(res.body.data ?? null, path).toBeNull();
    }
  });

  it('answers 403 on assign, board moves, QC pass and send back, and changes nothing', async () => {
    const all = { matchesInstructionSheet: true, meetingActionItemsDone: true, filesAttached: true };
    const tries: [string, object][] = [
      [`/work/orders/${orders.Sumon}/assign`, { assigneeId: rakib.id }],
      [`/work/orders/${orders.Mine}/assign`, { assigneeId: sumon.id }],
      [`/work/orders/${orders.Mine}/stage`, { stage: 'QC' }],
      [`/work/orders/${orders.Far}/qc-pass`, { checklist: all }],
      [`/work/orders/${orders.Far}/send-back`, { notes: 'Fix the header' }],
    ];
    for (const [path, body] of tries) {
      const res = await post(rakib, path, body);
      expect(res.status, path).toBe(403);
    }
    const after = await prisma.order.findMany({ where: { id: { in: [orders.Sumon, orders.Mine, orders.Far] } }, select: { id: true, assigneeId: true, opsStage: true } });
    const by = new Map(after.map((o) => [o.id, o]));
    expect(by.get(orders.Sumon)).toMatchObject({ assigneeId: sumon.id, opsStage: 'IN_PROGRESS' });
    expect(by.get(orders.Mine)).toMatchObject({ assigneeId: rakib.id, opsStage: 'IN_PROGRESS' });
    expect(by.get(orders.Far)).toMatchObject({ assigneeId: rakib.id, opsStage: 'QC' });
  });

  it('lets only the owner resolve a ticket from My dashboard', async () => {
    // A teammate and a member of another team are refused (403, or 404 when they cannot open the project).
    expect([403, 404]).toContain((await post(sumon, `/tickets/${tickets.mineIssue}/resolve`)).status);
    expect([403, 404]).toContain((await post(otherMember, `/tickets/${tickets.mineIssue}/resolve`)).status);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: tickets.mineIssue }, select: { status: true } })).status).toBe('OPEN');
    expect((await post(rakib, `/tickets/${tickets.mine}/resolve`)).status).toBe(403);
    expect((await post(rakib, `/tickets/${tickets.mineIssue}/resolve`)).status).toBe(200);
    // With the Client issue resolved, Mine waits on nobody: it leaves his list.
    const d = (await get(rakib, '/work/my-desk')).body.data;
    expect(ticketIds(d.tickets)).toEqual([]);
    expect(d.counts.openTickets).toBe(0);
  });
});
