import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-325 / ADR 0068: Ops stages (QC failed, Delivered, Revision), the one ticket count, late and due soon, posts that
// name their order, no Draft or Delivery from Operation, quick replies with an action, and the Escalation ticket.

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
import { isDueSoon, isLateOrder } from '../../src/modules/Work/work.mydesk';
import { kamStageFor } from '../../src/modules/Work/work.orderSync';
import { canMoveStage, setOpsStage } from '../../src/modules/Work/work.stage';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OS-${tag}-${name}`, fullName: name, email: `os-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let mona: U, imran: U, rakib: U, sumon: U, otherMgr: U, nadia: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const tickets: Record<string, string> = {};
let crafters = '';
let opsLine = '';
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
type Stage = 'TODO' | 'IN_PROGRESS' | 'DELIVERED';
const project = async (name: string) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `OS-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `os_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: crafters, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  return id;
};
const order = async (key: string, projectName: string, o: { assigneeId: string; opsStage: Stage; deadlineAt: Date; current?: boolean }) => {
  const id = (
    await prisma.order.create({
      data: {
        projectId: projects[projectName], orderKey: `OS-${tag}-${key}`, orderNumber: key, kamStatus: 'WIP', deliveredByTeamId: crafters, assigneeId: o.assigneeId,
        assignedAt: new Date(Date.now() - DAY), opsStage: o.opsStage, priority: 'MEDIUM', deadlineAt: o.deadlineAt, lastLogAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  orders[key] = id;
  if (o.current) await prisma.project.update({ where: { id: projects[projectName] }, data: { currentOrderId: id } });
  return id;
};
type TType = 'NO_DAILY_LOG' | 'QC_WAITING' | 'REQUEST_INFO' | 'CLIENT_ISSUE';
const ticket = async (key: string, projectName: string, orderKey: string, type: TType) => {
  const t = await prisma.ticket.create({
    data: { projectId: projects[projectName], orderId: orders[orderKey], type, ownerSide: type === 'REQUEST_INFO' ? 'SALES' : 'OPERATION', openedAt: new Date(Date.now() - 2 * HOUR) },
    select: { id: true },
  });
  tickets[key] = t.id;
};

beforeAll(async () => {
  [mona, imran, rakib, sumon, otherMgr, nadia, admin] = await Promise.all([
    mk('Mona'), mk('Imran'), mk('Rakib'), mk('Sumon'), mk('Othermgr'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const opsDept = await dept('OPERATION');
  opsLine = await unit('Ops line', 'SERVICE_LINE', opsDept);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherLine = await unit('Other line', 'SERVICE_LINE', opsDept);
  await unit('Other team', 'TEAM', otherLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rakib.id, unitId: crafters },
      { userId: sumon.id, unitId: crafters },
      { userId: otherMgr.id, unitId: otherLine, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `os ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  await project('One');
  await order('A', 'One', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + 5 * DAY), current: true });
  await order('B', 'One', { assigneeId: rakib.id, opsStage: 'TODO', deadlineAt: new Date(now + 6 * DAY) });
  await order('C', 'One', { assigneeId: sumon.id, opsStage: 'TODO', deadlineAt: new Date(now + 6 * DAY) });
  await project('Late');
  await order('L', 'Late', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now - 2 * HOUR), current: true });
  await project('Soon');
  await order('S', 'Soon', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + DAY), current: true });
  await project('Deliv');
  await order('D', 'Deliv', { assigneeId: rakib.id, opsStage: 'DELIVERED', deadlineAt: new Date(now - DAY), current: true });
  await ticket('aLog', 'One', 'A', 'NO_DAILY_LOG');
  await ticket('aIssue', 'One', 'A', 'CLIENT_ISSUE');
  await ticket('aInfo', 'One', 'A', 'REQUEST_INFO');
  await ticket('aQc', 'One', 'A', 'QC_WAITING');
  await ticket('lIssue', 'Late', 'L', 'CLIENT_ISSUE');
  // ADR 0070: the counts are by thread. One and Late wait on Operation through their open Client issue; Deliv's thread
  // waits on Sales; Sumon's thread on Sumo waits on Operation (the Lead's count only).
  await project('Sumo');
  await order('M', 'Sumo', { assigneeId: sumon.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + 6 * DAY), current: true });
  await prisma.threadTurn.create({ data: { projectId: projects.Deliv, side: 'SALES', since: new Date(now - 3 * HOUR) } });
  await prisma.threadTurn.create({ data: { projectId: projects.Sumo, side: 'OPERATION', since: new Date(now - HOUR) } });
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ticketIds, ...Object.values(orders)] } }] } });
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const stageOf = async (key: string) => (await prisma.order.findUniqueOrThrow({ where: { id: orders[key] } })).opsStage;

describe('T-325 · one ticket count', () => {
  it('gives a member the same count on the badge, My dashboard, its list and the thread headers', async () => {
    const counts = (await get(rakib, '/work/counts')).body.data;
    // ADR 0070 §5, §6: one per thread. Waiting on us: One and Late (open Client issues); the No daily log, Request info
    // and QC waiting rows on One are not counted. Waiting on Sales: Deliv's thread.
    expect(counts).toMatchObject({ myTickets: 2, waitingOnUs: 2, waitingOnSales: 1 });
    expect(typeof counts.myWork).toBe('number');

    const desk = (await get(rakib, '/work/my-desk')).body.data;
    expect(desk.counts).toMatchObject({ openTickets: 2, waitingOnUs: 2, waitingOnSales: 1 });
    // A thread with an open Client issue is listed by its ticket, which its owner may resolve; a plain thread by its
    // project, which is no ticket to resolve.
    expect(desk.tickets.map((t: { id: string }) => t.id).sort()).toEqual([tickets.aIssue, tickets.lIssue].sort());
    expect(desk.tickets.every((t: { canResolve: boolean }) => t.canResolve)).toBe(true);
    expect(desk.waitingOnSalesTickets.map((t: { id: string }) => t.id)).toEqual([projects.Deliv]);
    expect(desk.waitingOnSalesTickets[0]).toMatchObject({ type: 'THREAD', canResolve: false });

    // The thread header counts that one thread, inside the same scope.
    const one = (await get(rakib, `/work/projects/${projects.One}/work-stage`)).body.data;
    expect(one).toMatchObject({ orderId: orders.A, openTickets: 1, waitingOnUs: 1, waitingOnSales: 0 });
    const late = (await get(rakib, `/work/projects/${projects.Late}/work-stage`)).body.data;
    expect(late).toMatchObject({ orderId: orders.L, openTickets: 1, waitingOnUs: 1, waitingOnSales: 0 });
    const deliv = (await get(rakib, `/work/projects/${projects.Deliv}/work-stage`)).body.data;
    expect(deliv).toMatchObject({ openTickets: 1, waitingOnUs: 0, waitingOnSales: 1 });
    expect(one.waitingOnUs + late.waitingOnUs).toBe(counts.myTickets);
    expect(deliv.waitingOnSales).toBe(counts.waitingOnSales);
  });

  it('gives a Lead the team count on the badge, My dashboard and the Ops desk card', async () => {
    const counts = (await get(imran, '/work/counts')).body.data;
    // The team's threads waiting on Operation: One, Late and Sumon's Sumo. Deliv waits on Sales.
    expect(counts).toMatchObject({ myTickets: 3, waitingOnSales: 1 });
    const mine = (await get(imran, '/work/my-desk')).body.data;
    expect(mine.counts.waitingOnUs).toBe(counts.myTickets);
    expect(mine.counts.waitingOnSales).toBe(counts.waitingOnSales);
    // T-337 / ADR 0070 §5-6: the Ops desk card counts the same threads (One, Late, Sumo); the No daily log and QC
    // waiting reminders on A are never in it.
    const desk = (await get(imran, '/work/ops-desk')).body.data;
    expect(desk.counts).toMatchObject({ openTickets: 3, waitingOnUs: 3 });
    expect(desk.counts.openTickets).toBe(counts.myTickets);
    expect(desk.openTickets.map((t: { projectId: string }) => t.projectId).sort()).toEqual([projects.One, projects.Late, projects.Sumo].sort());
    expect(desk.openTickets.find((t: { projectId: string }) => t.projectId === projects.One)).toMatchObject({ id: tickets.aIssue, type: 'CLIENT_ISSUE' });
    expect(desk.openTickets.find((t: { projectId: string }) => t.projectId === projects.Sumo)).toMatchObject({ id: projects.Sumo, type: 'THREAD' });
    expect((await get(imran, `/work/projects/${projects.One}/work-stage`)).body.data).toMatchObject({ openTickets: 1, waitingOnUs: 1, waitingOnSales: 0 });
  });

  it('gives Sales no ticket count from the Operation scope', async () => {
    const counts = (await get(nadia, '/work/counts')).body.data;
    expect(counts).toMatchObject({ myTickets: null, waitingOnUs: null, waitingOnSales: null });
  });
});

describe('T-325 · late and due soon', () => {
  it('never counts a late order as due soon', async () => {
    const d = (await get(rakib, '/work/my-desk')).body.data;
    // L is late (2 h past), S is due tomorrow, A and B are days away, D is delivered (off My tasks).
    expect(d.counts).toMatchObject({ openOrders: 4, late: 1, dueSoon: 1 });
    const now = new Date();
    const lateRow = { internalDeadlineAt: null, deadlineAt: new Date(now.getTime() - HOUR), opsStage: 'IN_PROGRESS' as const };
    expect(isLateOrder(lateRow, now)).toBe(true);
    expect(isDueSoon(lateRow, now)).toBe(false);
    expect(isLateOrder({ internalDeadlineAt: null, deadlineAt: new Date(now.getTime() - HOUR), opsStage: 'DELIVERED' }, now)).toBe(false);
    expect(isDueSoon({ internalDeadlineAt: null, deadlineAt: new Date(now.getTime() + HOUR), opsStage: 'TODO' }, now)).toBe(true);
    expect(isDueSoon({ internalDeadlineAt: null, deadlineAt: new Date(now.getTime() + 3 * DAY), opsStage: 'TODO' }, now)).toBe(false);
  });
});

describe('T-325 · posts name their order', () => {
  it('writes a Daily log to the chosen order, not the current one', async () => {
    const res = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'DAILY_LOG', body: 'Built the footer', progress: 30, orderId: orders.B });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [a, b] = await Promise.all([
      prisma.order.findUniqueOrThrow({ where: { id: orders.A } }),
      prisma.order.findUniqueOrThrow({ where: { id: orders.B } }),
    ]);
    expect(b).toMatchObject({ progress: 30, opsStage: 'IN_PROGRESS' });
    expect(a.progress).toBeNull();
    expect((await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId } })).orderId).toBe(orders.B);
  });

  it('refuses an order the caller may not act on, and an order of another project', async () => {
    // Sumon reaches the project through his own order C, but B is Rakib's.
    const notHis = await post(sumon, `/work/projects/${projects.One}/items`, { kind: 'DAILY_LOG', body: 'Not my order', progress: 10, orderId: orders.B });
    expect(notHis.status).toBe(403);
    const elsewhere = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'DAILY_LOG', body: 'Wrong project', progress: 10, orderId: orders.L });
    expect(elsewhere.status).toBe(404);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orders.B } })).progress).toBe(30);
  });
});

describe('T-338 · Draft and Delivery from Operation', () => {
  // T-338 / ADR 0072 (amends T-325 / ADR 0068 §5): Operation sends Draft and Delivery again. A member's goes to QC;
  // the Team Lead's own post goes straight through. Only the Lead's post is made here, so the order stages stay put.
  it('lets the Team Lead post them straight through, with no QC hold', async () => {
    for (const updateType of ['DRAFT', 'DELIVERY']) {
      const res = await post(imran, `/work/projects/${projects.One}/items`, { kind: 'WORK_UPDATE', body: 'Here is the work', updateType });
      expect(res.status, updateType + JSON.stringify(res.body)).toBe(200);
      const item = await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId }, select: { updateType: true, qcState: true } });
      expect(item).toMatchObject({ updateType, qcState: null });
    }
    expect(await stageOf('A')).toBe('IN_PROGRESS');
  });
});

describe('T-325 · stage machine', () => {
  it('QC send-back sets QC failed; the next Daily log moves it to In progress', async () => {
    expect((await post(rakib, `/work/orders/${orders.A}/submit-qc`)).status).toBe(200);
    expect(await stageOf('A')).toBe('QC');
    const back = await post(imran, `/work/orders/${orders.A}/send-back`, { notes: 'Fix the header' });
    expect(back.status).toBe(200);
    expect(back.body.data.stage).toBe('QC_FAILED');
    expect(await stageOf('A')).toBe('QC_FAILED');
    const log = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'DAILY_LOG', body: 'Fixed the header', progress: 80, orderId: orders.A });
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    expect(await stageOf('A')).toBe('IN_PROGRESS');
  });

  it('resolving an Issue or a Client issue ticket leaves the stage alone', async () => {
    const before = await stageOf('A');
    const issue = await prisma.issueEntry.create({
      data: { orderNumber: `OS-${tag}-One`, projectId: projects.One, clientName: 'One', summary: 'Client is unhappy', status: 'OPEN', serviceLineId: opsLine, teamId: crafters, createdById: admin.id },
      select: { id: true },
    });
    const res = await post(admin, `/issues/${issue.id}/status`, { version: 0, status: 'RESOLVED', note: 'Sorted', attachments: [{ key: `ISSUE_ATTACHMENT/${admin.id}/${randomUUID()}-proof.png`, name: 'proof.png', contentType: 'image/png', size: 10 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stageOf('A')).toBe(before);
    // The Daily log above answered the first Client issue, so open a fresh one.
    await ticket('aIssue2', 'One', 'A', 'CLIENT_ISSUE');
    expect((await post(rakib, `/tickets/${tickets.aIssue2}/resolve`)).status).toBe(200);
    expect(await stageOf('A')).toBe(before);
  });

  it('follows the KAM sheet: Delivered, Revision, Cancelled, reopen', () => {
    expect(kamStageFor('DELIVERED', 'DELIVERY_REQUESTED')).toBe('DELIVERED');
    expect(kamStageFor('REVISION', 'DELIVERED')).toBe('REVISION');
    expect(kamStageFor('CANCELLED', 'IN_PROGRESS')).toBe('DONE');
    expect(kamStageFor('WIP', 'DELIVERED')).toBe('TODO');
    expect(kamStageFor('WIP', 'IN_PROGRESS')).toBeUndefined();
  });

  it('refuses a change the transition table does not list', async () => {
    expect(canMoveStage('DELIVERED', 'IN_PROGRESS')).toBe(false);
    expect(canMoveStage('QC', 'QC_FAILED')).toBe(true);
    const changed = await prisma.$transaction((tx) => setOpsStage(tx, { orderId: orders.D, to: 'IN_PROGRESS', actorId: null }));
    expect(changed).toBeNull();
    expect(await stageOf('D')).toBe('DELIVERED');
    // A Lead cannot set Delivered by hand.
    expect((await post(imran, `/work/orders/${orders.S}/stage`, { stage: 'DELIVERED' })).status).toBe(422);
  });
});

describe('T-325 · quick replies carry an action', () => {
  it('lists each phrase with its action and stages, keeping the plain texts', async () => {
    const p = (await get(rakib, '/work/quick-phrases')).body.data;
    expect(p.OPERATION).toHaveLength(8);
    expect(p.OPERATION).not.toContain('Done, please check and share with client');
    expect(p.actions.OPERATION[2]).toMatchObject({ index: 2, action: 'SUBMIT_QC', text: p.OPERATION[2] });
    expect(p.actions.OPERATION[3]).toMatchObject({ action: 'REQUEST_INFO' });
    expect(p.actions.SALES.every((x: { action: string }) => x.action === 'MESSAGE')).toBe(true);
  });

  it('"Need more info from the client" moves the turn to Sales (no ticket since ADR 0070 §4) and the order waits on Sales', async () => {
    expect(await prisma.threadTurn.findUnique({ where: { projectId: projects.Soon } })).toBeNull();
    const res = await post(rakib, `/work/projects/${projects.Soon}/quick`, { phrase: 3, orderId: orders.S });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.action).toBe('REQUEST_INFO');
    expect(await prisma.ticket.count({ where: { orderId: orders.S, type: 'REQUEST_INFO', status: 'OPEN' } })).toBe(0);
    expect(await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: projects.Soon } })).toMatchObject({ side: 'SALES', holdOrderId: orders.S });
    expect(await stageOf('S')).toBe('WAITING_ON_SALES');
  });
});

describe('T-325 · Escalation ticket', () => {
  let first = '';
  it('a Lead opens it for the Operation Manager; a member cannot', async () => {
    expect((await post(rakib, `/work/orders/${orders.L}/escalate`, {})).status).toBe(403);
    const res = await post(imran, `/work/orders/${orders.L}/escalate`, { note: 'Client keeps changing scope' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.managerId).toBe(mona.id);
    first = res.body.data.ticketId;
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: first } })).toMatchObject({ type: 'ESCALATION', ownerSide: 'OPERATION', status: 'OPEN' });
    expect((await post(imran, `/work/orders/${orders.L}/escalate`, {})).status).toBe(409);
  });

  it('only that Manager or the Super Admin closes it', async () => {
    expect((await post(imran, `/tickets/${first}/resolve`)).status).toBe(403);
    expect((await post(rakib, `/tickets/${first}/resolve`)).status).toBe(403);
    expect([403, 404]).toContain((await post(otherMgr, `/tickets/${first}/resolve`)).status);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: first } })).status).toBe('OPEN');
    expect((await post(mona, `/tickets/${first}/resolve`)).status).toBe(200);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: first } })).status).toBe('CLOSED');

    const second = (await post(imran, `/work/orders/${orders.L}/escalate`, {})).body.data.ticketId;
    expect((await post(admin, `/tickets/${second}/resolve`)).status).toBe(200);
  });
});
