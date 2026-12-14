import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-299 / ADR 0060 §6, C8, v4 UI wording 3.4-3.6, 3.14: Ops desk, My tasks, Sales desk Home and the Project panel's
// Work stage. Each is limited by role on the server and by the access rule; every count equals its list.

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
import { dhakaDay } from '../../src/modules/Ticket/ticket.owner';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `DK-${tag}-${name}`, fullName: name, email: `dk-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let imran: U, rakib: U, sumon: U, bina: U, pavel: U, otherHead: U, otherMember: U, nadia: U, tania: U, lina: U, otherSalesLead: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const holdShifts: string[] = [];
const profiles: Record<string, string> = {};
let crafters = '';
let otherOps = '';
let sourceId = '';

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
type OrderIn = {
  assigneeId?: string | null;
  opsStage?: 'TODO' | 'IN_PROGRESS' | 'QC' | 'DONE';
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
  deadlineAt?: Date;
  lastLogAt?: Date;
  progress?: number;
};
const project = async (name: string, teamId: string, profile: string, order: OrderIn, earlier?: OrderIn) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `DK-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `dk_${tag}`, profileId: profiles[profile], clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const make = (key: string, o: OrderIn) =>
    prisma.order.create({
      data: {
        projectId: id, orderKey: `DK-${tag}-${key}`, orderNumber: key, kamStatus: o.opsStage === 'DONE' ? 'DELIVERED' : 'WIP', deliveredByTeamId: teamId,
        assigneeId: o.assigneeId ?? null, assignedAt: o.assigneeId ? new Date(Date.now() - DAY) : null, opsStage: o.opsStage ?? 'IN_PROGRESS',
        priority: o.priority ?? 'MEDIUM', deadlineAt: o.deadlineAt ?? null, lastLogAt: o.lastLogAt ?? null, progress: o.progress ?? null,
      },
      select: { id: true },
    });
  if (earlier) await make(`${name}-0`, earlier);
  const o = await make(`${name}-1`, order);
  await prisma.project.update({ where: { id }, data: { currentOrderId: o.id } });
  orders[name] = o.id;
  return { projectId: id, orderId: o.id };
};
const ticket = (name: string, type: 'REQUEST_INFO' | 'REQUEST_DELIVERY' | 'CLIENT_UPDATE_DUE' | 'NO_DAILY_LOG', profile: string) =>
  prisma.ticket.create({
    data: {
      projectId: projects[name], orderId: orders[name], type, ownerSide: type === 'NO_DAILY_LOG' ? 'OPERATION' : 'SALES',
      profileId: type === 'NO_DAILY_LOG' ? null : profiles[profile], openedAt: new Date(Date.now() - 2 * HOUR),
    },
  });

let salesTeam = '';
beforeAll(async () => {
  [imran, rakib, sumon, bina, pavel, otherHead, otherMember, nadia, tania, lina, otherSalesLead, admin] = await Promise.all([
    mk('Imran'), mk('Rakib'), mk('Sumon'), mk('Bina'), mk('Pavel'), mk('Otherhead'), mk('Othermember'),
    mk('Nadia'), mk('Tania'), mk('Lina'), mk('Othersales'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  const otherSales = await unit('Other sales', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rakib.id, unitId: crafters },
      { userId: sumon.id, unitId: crafters },
      { userId: bina.id, unitId: crafters },
      { userId: pavel.id, unitId: crafters },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: otherMember.id, unitId: otherOps },
      { userId: nadia.id, unitId: salesTeam },
      { userId: tania.id, unitId: salesTeam },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
      { userId: otherSalesLead.id, unitId: otherSales, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  for (const [key, team] of [['A', salesTeam], ['B', salesTeam], ['C', otherSales]] as const)
    profiles[key] = (await prisma.profile.create({ data: { name: `dk_${tag}_${key}`, salesTeamId: team }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profiles.A));
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `dk ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  // Bina stands in for Imran today; Pavel's away dates are next week.
  const today = dhakaDay(new Date());
  await prisma.leadBackup.createMany({
    data: [
      { teamId: crafters, leadId: imran.id, backupUserId: bina.id, awayFrom: today, awayTo: today, createdById: imran.id },
      { teamId: crafters, leadId: imran.id, backupUserId: pavel.id, awayFrom: new Date(today.getTime() + 5 * DAY), awayTo: new Date(today.getTime() + 6 * DAY), createdById: imran.id },
    ],
  });
  // New: unassigned and late; the project's earlier order was Rakib's.
  await project('New', crafters, 'A', { opsStage: 'TODO', deadlineAt: new Date(now - 2 * HOUR) }, { assigneeId: rakib.id, opsStage: 'DONE' });
  await project('High', crafters, 'A', { assigneeId: rakib.id, priority: 'HIGH', deadlineAt: new Date(now + 5 * DAY) });
  await project('Low', crafters, 'B', { assigneeId: rakib.id, priority: 'LOW', opsStage: 'QC', deadlineAt: new Date(now + DAY) });
  await project('Sumon', crafters, 'A', { assigneeId: sumon.id, deadlineAt: new Date(now + 3 * DAY), lastLogAt: new Date() });
  await project('Other', otherOps, 'C', { assigneeId: otherMember.id, deadlineAt: new Date(now - 2 * HOUR) });
  await prisma.projectHelper.create({ data: { projectId: projects.Sumon, userId: rakib.id, addedById: imran.id } });
  await ticket('High', 'REQUEST_INFO', 'A');
  await ticket('Low', 'REQUEST_DELIVERY', 'B');
  await ticket('Sumon', 'CLIENT_UPDATE_DUE', 'A');
  await ticket('Sumon', 'NO_DAILY_LOG', 'A');
  await ticket('Other', 'REQUEST_INFO', 'C');
  await ticket('Other', 'NO_DAILY_LOG', 'C');
  // ADR 0070 §6: Requests from Operation are open threads whose turn is on Sales (the Request info put it there).
  for (const name of ['High', 'Other']) {
    await prisma.project.update({ where: { id: projects[name] }, data: { workOpen: true } });
    await prisma.threadTurn.create({ data: { projectId: projects[name], side: 'SALES', since: new Date(Date.now() - 2 * HOUR) } });
  }
  // T-337 / ADR 0070 §5-6: the Ops desk's Open tickets are the threads waiting on Operation, so Sumon's thread waits there.
  await prisma.project.update({ where: { id: projects.Sumon }, data: { workOpen: true } });
  await prisma.threadTurn.create({ data: { projectId: projects.Sumon, side: 'OPERATION', since: new Date(Date.now() - HOUR) } });
  const noon = new Date(today.getTime() - 6 * HOUR + 12 * HOUR);
  await prisma.updateMeeting.createMany({
    data: [
      { projectId: projects.High, orderId: orders.High, scheduledAt: noon, createdById: lina.id },
      { projectId: projects.Other, orderId: orders.Other, scheduledAt: noon, createdById: otherSalesLead.id },
      { projectId: projects.High, orderId: orders.High, scheduledAt: new Date(noon.getTime() + 2 * DAY), createdById: lina.id },
    ],
  });
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `DK-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: { in: Object.values(profiles) } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
type Row = { orderId: string | null; projectId: string };
const has = (rows: Row[], name: string) => rows.some((r) => r.orderId === orders[name] || r.projectId === projects[name]);

describe('T-299 · Ops desk', () => {
  it('gives the Lead four counts that equal their lists, limited to the Lead team', async () => {
    const res = await get(imran, `/work/ops-desk?teamId=${crafters}`);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.teams).toEqual([crafters]);
    expect(d.counts.newOrders).toBe(d.newOrders.length);
    expect(d.newOrders.map((o: Row) => o.orderId)).toEqual([orders.New]);
    expect(d.newOrders[0]).toMatchObject({ risk: { code: 'LATE', label: 'Late' }, suggestion: { userId: rakib.id, label: 'Assign to Rakib' } });
    // ADR 0091: no Open tickets list or count; the thread count stays as waitingOnUs.
    expect(d).not.toHaveProperty('openTickets');
    expect(d.counts).not.toHaveProperty('openTickets');
    expect(d.counts.waitingOnUs).toBeGreaterThan(0);
    // QC waiting and At risk equal the lists their cards open.
    const qc = await get(imran, `/work/qc?teamId=${crafters}`);
    expect(d.counts.qcWaiting).toBe(qc.body.data.orders.length);
    expect(d.counts.qcWaiting).toBe(1);
    const risk = await get(imran, `/work/needs-attention?teamId=${crafters}`);
    expect(d.counts.atRisk).toBe(risk.body.data.orders.length);
    expect(has(risk.body.data.orders, 'Other')).toBe(false);
    // Members with their load.
    const members = d.members[0].members as { id: string; activeOrders: number; line: string }[];
    expect(members.find((m) => m.id === rakib.id)).toMatchObject({ activeOrders: 2, line: 'Rakib · 2 active orders' });
    expect(members.some((m) => m.id === otherMember.id)).toBe(false);
  });

  it('keeps another team hidden from its Lead and refuses the Lead on a team that is not theirs', async () => {
    const other = await get(otherHead, '/work/ops-desk');
    expect(other.status).toBe(200);
    expect(other.body.data.teams).toEqual([otherOps]);
    expect(has(other.body.data.newOrders, 'New')).toBe(false);
    expect((await get(otherHead, `/work/ops-desk?teamId=${crafters}`)).status).toBe(403);
  });

  it('refuses an Ops member and Sales roles', async () => {
    for (const u of [rakib, sumon, nadia, lina]) expect((await get(u, '/work/ops-desk')).status).toBe(403);
  });

  it('lets the backup in only inside the away dates', async () => {
    const res = await get(bina, '/work/ops-desk');
    expect(res.status).toBe(200);
    expect(res.body.data.teams).toEqual([crafters]);
    expect(res.body.data.backupFor).toEqual([expect.objectContaining({ teamId: crafters, leadName: 'Imran' })]);
    expect((await get(pavel, '/work/ops-desk')).status).toBe(403);
  });
});

describe('T-299 · My tasks', () => {
  it('lists the member assigned orders and helper projects, High priority first, with marks', async () => {
    const res = await get(rakib, '/work/my-tasks');
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.count).toBe(d.tasks.length);
    expect(d.tasks.map((t: Row) => t.projectId)).toEqual([projects.High, projects.Sumon, projects.Low]);
    const [high, helper, low] = d.tasks;
    expect(high).toMatchObject({ helper: false, stageLabel: 'In progress', noLogToday: true, marks: ['No log today'], openTickets: 1 });
    expect(high.reminders[0]).toMatchObject({ name: 'Request info' });
    expect(high.deadlineText).toMatch(/^Due \d+ \w{3}$/);
    expect(helper).toMatchObject({ helper: true, marks: ['Helper'], orderId: orders.Sumon });
    expect(low).toMatchObject({ stageLabel: 'QC', priority: 'LOW' });
  });

  it('never shows an order assigned to someone else', async () => {
    const res = await get(sumon, '/work/my-tasks');
    expect(res.status).toBe(200);
    expect(res.body.data.tasks.map((t: Row) => t.orderId)).toEqual([orders.Sumon]);
    const other = await get(otherMember, '/work/my-tasks');
    expect(other.body.data.tasks.map((t: Row) => t.orderId)).toEqual([orders.Other]);
    expect(other.body.data.tasks[0]).toMatchObject({ lateMinutes: expect.any(Number), deadlineText: expect.stringMatching(/^Late by /) });
  });

  it('refuses Sales roles', async () => {
    for (const u of [nadia, lina]) expect((await get(u, '/work/my-tasks')).status).toBe(403);
  });
});

describe('T-299 · Sales desk Home', () => {
  type Home = { counts: Record<string, number>; requestsFromOps: Row[]; clientUpdatesDue: Row[]; meetingsToday: Row[]; readyToDeliver: Row[]; clientIssues: Row[] };
  const countsMatch = (d: Home) => {
    expect(d.counts).toEqual({
      requestsFromOps: d.requestsFromOps.length,
      clientUpdatesDue: d.clientUpdatesDue.length,
      meetingsToday: d.meetingsToday.length,
      readyToDeliver: d.readyToDeliver.length,
      clientIssues: d.clientIssues.length,
    });
  };

  it('counts only the profile a member holds', async () => {
    const res = await get(nadia, '/work/sales-desk');
    expect(res.status).toBe(200);
    const d = res.body.data as Home;
    countsMatch(d);
    // ADR 0070 §6: Requests from Operation are the threads waiting on Sales (High); Client update due is its own list.
    expect(d.counts).toEqual({ requestsFromOps: 1, clientUpdatesDue: 1, meetingsToday: 1, readyToDeliver: 0, clientIssues: 0 });
    expect(has(d.requestsFromOps, 'High')).toBe(true);
  });

  it('gives zero to a member with no shift', async () => {
    const res = await get(tania, '/work/sales-desk');
    expect(res.status).toBe(200);
    expect(res.body.data.counts).toEqual({ requestsFromOps: 0, clientUpdatesDue: 0, meetingsToday: 0, readyToDeliver: 0, clientIssues: 0 });
  });

  it('gives a Lead the team, never another Sales team', async () => {
    const res = await get(lina, '/work/sales-desk');
    expect(res.status).toBe(200);
    const d = res.body.data as Home;
    countsMatch(d);
    // ADR 0070 §10: a Lead's own waiting threads ("Mine") are the free profiles of the team; High is on profile A,
    // which Nadia holds, so it waits on her, not on the Lead. The Team view (teamId) has it.
    expect(d.counts).toEqual({ requestsFromOps: 0, clientUpdatesDue: 1, meetingsToday: 1, readyToDeliver: 1, clientIssues: 0 });
    const team = (await get(lina, `/work/sales-desk?teamId=${salesTeam}`)).body.data as Home;
    countsMatch(team);
    expect(team.requestsFromOps.map((r) => r.projectId)).toEqual([projects.High]);
    for (const list of [d.requestsFromOps, d.meetingsToday, team.requestsFromOps, team.meetingsToday]) expect(has(list, 'Other')).toBe(false);
    const other = (await get(otherSalesLead, '/work/sales-desk')).body.data as Home;
    countsMatch(other);
    expect(other.requestsFromOps.map((r) => r.projectId)).toEqual([projects.Other]);
    expect(has(other.readyToDeliver, 'Low')).toBe(false);
  });

  it('refuses Ops roles', async () => {
    for (const u of [imran, rakib]) expect((await get(u, '/work/sales-desk')).status).toBe(403);
  });
});

describe('T-299 · Project panel Work stage', () => {
  it('gives the stage line and the open ticket count that matches the ticket list', async () => {
    await prisma.order.update({ where: { id: orders.High }, data: { progress: 60 } });
    const res = await get(nadia, `/work/projects/${projects.High}/work-stage`);
    expect(res.status).toBe(200);
    expect(res.body.data.workStage).toMatchObject({ stage: 'IN_PROGRESS', progress: 60, line: 'In progress · 60% · Rakib' });
    const list = await get(nadia, `/tickets/projects/${projects.High}`);
    expect(res.body.data.openTickets).toBe(list.body.data.tickets.length);
    const fresh = await get(imran, `/work/projects/${projects.New}/work-stage`);
    expect(fresh.body.data.workStage.line).toBe('To do · not assigned yet');
  });

  it('is hidden from people who may not open the project', async () => {
    for (const u of [sumon, otherHead, otherSalesLead]) expect((await get(u, `/work/projects/${projects.High}/work-stage`)).status).toBe(404);
  });
});
