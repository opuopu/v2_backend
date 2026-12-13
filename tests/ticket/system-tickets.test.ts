import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-298 / ADR 0060 §6.2: the minute job opens New order not assigned, No daily log and Client update due by itself,
// at most one open per order and type (the partial unique index, quiet under overlapping runs), fires each step once
// and closes each ticket when its cause ends. New order not assigned and QC waiting belong to the Ops Lead (or the
// backup inside away dates). The clock is the `now` passed to the job.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dhakaDay, ownerOf, ownerSelect } from '../../src/modules/Ticket/ticket.owner';
import { runSystemTickets } from '../../src/modules/Ticket/ticket.system';
import { runTicketTimerJob } from '../../src/modules/Ticket/ticket.timer.service';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `ST-${tag}-${name}`, fullName: name, email: `st-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const MIN = 60_000;
const DAY = 24 * HOUR;
const SLA = {
  'sla.newOrderUnassigned.escalation1Hours': 3,
  'sla.noDailyLog.reminderHours': 24,
  'sla.noDailyLog.escalation1Hours': 48,
  'sla.clientUpdateDue.reminderHours': 48,
  'sla.clientUpdateDue.escalation1Hours': 72,
} as const;
let saved: { key: string; value: unknown }[] = [];

let rakib: U, imran: U, deputy: U, opsMgr: U, nadia: U, lina: U, admin: U;
const units: string[] = [];
const holdShifts: string[] = [];
let crafters = '';
let profile = '';
let sourceId = '';
const projects: string[] = [];
let since = new Date();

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

/** A project of the test profile and team with one current order. */
const project = async (name: string, order: { assigneeId?: string; opsStage?: 'TODO' | 'IN_PROGRESS'; lastLogAt?: Date } = {}) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `ST-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `st_${tag}`, profileId: profile, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: crafters, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects.push(id);
  const orderId = (
    await prisma.order.create({
      data: { projectId: id, orderKey: `ST-${tag}-${name}-1`, orderNumber: `${name}-1`, kamStatus: 'WIP', deliveredByTeamId: crafters, assigneeId: order.assigneeId ?? null, opsStage: order.opsStage ?? 'TODO', lastLogAt: order.lastLogAt ?? null },
      select: { id: true, createdAt: true },
    })
  );
  await prisma.project.update({ where: { id }, data: { currentOrderId: orderId.id } });
  return { projectId: id, orderId: orderId.id, createdAt: orderId.createdAt };
};

const runSys = (now: Date, projectId: string, from: Date = since) => runSystemTickets(now, { projectIds: [projectId], since: from });
const runTimers = (now: Date, projectId: string) => runTicketTimerJob(now, { projectIds: [projectId] });
const tickets = (orderId: string, type: 'NEW_ORDER_UNASSIGNED' | 'NO_DAILY_LOG' | 'CLIENT_UPDATE_DUE', status?: 'OPEN' | 'CLOSED') =>
  prisma.ticket.findMany({ where: { orderId, type, ...(status ? { status } : {}) }, select: { id: true, status: true, openedAt: true, closedById: true }, orderBy: { openedAt: 'asc' } });
const steps = (ticketId: string) => prisma.ticketStep.findMany({ where: { ticketId }, select: { step: true, meta: true } });
const bells = (userId: string, ticketId: string) =>
  prisma.notification.findMany({ where: { recipientId: userId, payload: { path: ['ticketId'], equals: ticketId } }, select: { type: true, payload: true } });

beforeAll(async () => {
  [rakib, imran, deputy, opsMgr, nadia, lina, admin] = await Promise.all([mk('Rakib'), mk('Imran'), mk('Deputy'), mk('Opsmgr'), mk('Nadia'), mk('Lina'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const salesTeam = await unit('Sales Team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: deputy.id, unitId: crafters, position: 'DEPUTY' },
      { userId: opsMgr.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profile = (await prisma.profile.create({ data: { name: `st_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `st ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  saved = (await prisma.appSetting.findMany({ where: { key: { in: Object.keys(SLA) } }, select: { key: true, value: true } })).map((r) => ({ key: r.key, value: r.value }));
  for (const [key, value] of Object.entries(SLA)) await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  since = new Date(Date.now() - HOUR);
});

afterAll(async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: Object.keys(SLA) } } });
  for (const s of saved) await prisma.appSetting.create({ data: { key: s.key, value: s.value as number } });
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `ST-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: projects } }, select: { id: true } })).map((t) => t.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: projects } }, select: { id: true } })).map((o) => o.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ticketIds, ...orderIds] } }, { actorId: { in: userIds } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.project.updateMany({ where: { id: { in: projects } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('T-298 · New order not assigned', () => {
  it('opens once for a new order, escalates once at 3 h to the backup and the Operation Manager, and closes on assign', async () => {
    const p = await project('Fresh');
    const t0 = p.createdAt;
    await runSys(new Date(t0.getTime() + MIN), p.projectId);
    await runSys(new Date(t0.getTime() + 2 * MIN), p.projectId);
    const open = await tickets(p.orderId, 'NEW_ORDER_UNASSIGNED', 'OPEN');
    expect(open).toHaveLength(1);
    expect(open[0].openedAt.getTime()).toBe(t0.getTime());
    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: open[0].id }, select: { ...ownerSelect, openedById: true, dueAt: true } });
    expect(ticket.openedById).toBeNull();
    expect(ticket.dueAt?.getTime()).toBe(t0.getTime() + 3 * HOUR);
    const owner = await ownerOf(prisma, ticket);
    expect(owner).toMatchObject({ userId: imran.id, via: 'OPS_LEAD', line: 'Owner: Ops Lead · not assigned' });
    const opened = await prisma.workEvent.findFirst({ where: { orderId: p.orderId, type: 'TICKET_OPENED' }, select: { actorId: true, meta: true } });
    expect(opened?.actorId).toBeNull();
    expect((opened?.meta as { line: string }).line).toBe('New order not assigned ticket opened for Imran');
    expect(await prisma.auditLog.count({ where: { entity: 'TICKET', entityId: open[0].id, action: 'CREATE', actorId: null } })).toBe(1);

    // 3 h: one escalation, to the Lead's backup (the Deputy, no away row) and the Operation Manager.
    const at3 = new Date(t0.getTime() + 3 * HOUR + MIN);
    await runTimers(at3, p.projectId);
    await runTimers(new Date(at3.getTime() + MIN), p.projectId);
    const fired = await steps(open[0].id);
    expect(fired.map((s) => s.step)).toEqual(['ESCALATION_1']);
    expect([...(fired[0].meta as { notifiedUserIds: string[] }).notifiedUserIds].sort()).toEqual([deputy.id, opsMgr.id].sort());
    const bell = await bells(deputy.id, open[0].id);
    expect(bell).toHaveLength(1);
    expect((bell[0].payload as { text: string; title: string })).toMatchObject({ text: `Order #Fresh-1 on Fresh ${tag} has not been assigned for 3 h`, title: 'Order not assigned' });

    // Assigning closes it at once (the Lead is the closer), and nothing reopens.
    const res = await request(app).post(`/api/v1/work/orders/${p.orderId}/assign`).set(auth(imran.id)).send({ assigneeId: rakib.id });
    expect(res.status).toBe(200);
    const after = await tickets(p.orderId, 'NEW_ORDER_UNASSIGNED');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ status: 'CLOSED', closedById: imran.id });
    await runSys(new Date(at3.getTime() + HOUR), p.projectId);
    expect(await tickets(p.orderId, 'NEW_ORDER_UNASSIGNED')).toHaveLength(1);
  });

  it('the job closes it when the order got an assignee another way; an order from before the job started gets none', async () => {
    const p = await project('Quiet');
    await runSys(new Date(p.createdAt.getTime() + MIN), p.projectId);
    expect(await tickets(p.orderId, 'NEW_ORDER_UNASSIGNED', 'OPEN')).toHaveLength(1);
    await prisma.order.update({ where: { id: p.orderId }, data: { assigneeId: rakib.id } });
    await runSys(new Date(p.createdAt.getTime() + 2 * MIN), p.projectId);
    const t = await tickets(p.orderId, 'NEW_ORDER_UNASSIGNED');
    expect(t[0]).toMatchObject({ status: 'CLOSED', closedById: null });

    const old = await project('Old');
    await runSystemTickets(new Date(old.createdAt.getTime() + MIN), { projectIds: [old.projectId], since: new Date(old.createdAt.getTime() + 1) });
    expect(await tickets(old.orderId, 'NEW_ORDER_UNASSIGNED')).toHaveLength(0);
  });

  it('is owned by the backup inside the away dates', async () => {
    const day = dhakaDay(new Date());
    await prisma.leadBackup.create({ data: { teamId: crafters, leadId: imran.id, backupUserId: rakib.id, awayFrom: new Date(day.getTime() - DAY), awayTo: new Date(day.getTime() + DAY), createdById: imran.id } });
    try {
      const p = await project('Away');
      await runSys(new Date(p.createdAt.getTime() + MIN), p.projectId);
      const [t] = await tickets(p.orderId, 'NEW_ORDER_UNASSIGNED', 'OPEN');
      const owner = await ownerOf(prisma, await prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, select: ownerSelect }));
      expect(owner.userId).toBe(rakib.id);
    } finally {
      await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
    }
  });
});

describe('T-298 · QC waiting owner', () => {
  it('is the Ops Lead, not the assignee', async () => {
    const p = await project('Qc', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', lastLogAt: new Date() });
    const qc = await prisma.ticket.create({ data: { projectId: p.projectId, orderId: p.orderId, type: 'QC_WAITING', ownerSide: 'OPERATION' }, select: ownerSelect });
    expect(await ownerOf(prisma, qc)).toMatchObject({ userId: imran.id, via: 'OPS_LEAD', line: 'Owner: Imran' });
    // A person ticket on the same order still belongs to the assignee.
    const issue = await prisma.ticket.create({ data: { projectId: p.projectId, orderId: p.orderId, type: 'CLIENT_ISSUE', ownerSide: 'OPERATION' }, select: ownerSelect });
    expect((await ownerOf(prisma, issue)).userId).toBe(rakib.id);
    await prisma.ticket.updateMany({ where: { id: { in: [qc.id, issue.id] } }, data: { status: 'CLOSED' } });
  });
});

describe('T-298 · No daily log', () => {
  it('reminds the assignee at 24 h and the Lead at 48 h, once each, and a Daily log closes it', async () => {
    const t0 = new Date();
    const p = await project('Logs', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', lastLogAt: t0 });
    await runSys(new Date(t0.getTime() + 23 * HOUR), p.projectId);
    expect(await tickets(p.orderId, 'NO_DAILY_LOG')).toHaveLength(0);
    const at24 = new Date(t0.getTime() + 24 * HOUR + MIN);
    await runSys(at24, p.projectId);
    await runTimers(at24, p.projectId);
    await runSys(at24, p.projectId);
    await runTimers(at24, p.projectId);
    const [t] = await tickets(p.orderId, 'NO_DAILY_LOG', 'OPEN');
    expect(t.openedAt.getTime()).toBe(t0.getTime() + 24 * HOUR);
    expect((await steps(t.id)).map((s) => s.step)).toEqual(['REMINDER']);
    const bell = await bells(rakib.id, t.id);
    expect(bell).toHaveLength(1);
    expect(bell[0].payload).toMatchObject({ text: `No daily log on Logs ${tag} for 24 h. Add one now.`, title: 'Daily log due' });

    const at48 = new Date(t0.getTime() + 48 * HOUR + MIN);
    await runTimers(at48, p.projectId);
    await runTimers(at48, p.projectId);
    expect((await steps(t.id)).map((s) => s.step).sort()).toEqual(['ESCALATION_1', 'REMINDER']);
    expect(await bells(imran.id, t.id)).toHaveLength(1);

    const res = await request(app).post(`/api/v1/work/projects/${p.projectId}/items`).set(auth(rakib.id)).send({ kind: 'DAILY_LOG', body: 'Finished the header today', progress: 40 });
    expect(res.status).toBe(200);
    expect(await tickets(p.orderId, 'NO_DAILY_LOG', 'OPEN')).toHaveLength(0);
    const closed = await tickets(p.orderId, 'NO_DAILY_LOG', 'CLOSED');
    expect(closed[0].closedById).toBe(rakib.id);
    const line = await prisma.workEvent.findFirst({ where: { projectId: p.projectId, type: 'TICKET_CLOSED' }, select: { meta: true } });
    expect((line?.meta as { line: string }).line).toMatch(/^Ticket closed by Rakib · /);
  });

  it('two overlapping runs open one ticket', async () => {
    const t0 = new Date(Date.now() - 30 * HOUR);
    const p = await project('Race', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', lastLogAt: t0 });
    const now = new Date();
    const out = await Promise.all([runSys(now, p.projectId, t0), runSys(now, p.projectId, t0), runSys(now, p.projectId, t0)]);
    expect(out.reduce((n, o) => n + o.opened, 0)).toBeGreaterThanOrEqual(1);
    expect(await tickets(p.orderId, 'NO_DAILY_LOG', 'OPEN')).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { entity: 'TICKET', action: 'CREATE', meta: { path: ['orderId'], equals: p.orderId } } })).toBeGreaterThanOrEqual(1);
    expect(await prisma.workEvent.count({ where: { orderId: p.orderId, type: 'TICKET_OPENED', meta: { path: ['type'], equals: 'NO_DAILY_LOG' } } })).toBe(1);
  });

  it('closes when the order leaves In progress', async () => {
    const t0 = new Date(Date.now() - 30 * HOUR);
    const p = await project('Leave', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', lastLogAt: t0 });
    await runSys(new Date(), p.projectId, t0);
    expect(await tickets(p.orderId, 'NO_DAILY_LOG', 'OPEN')).toHaveLength(1);
    await prisma.order.update({ where: { id: p.orderId }, data: { opsStage: 'QC' } });
    await runSys(new Date(), p.projectId, t0);
    expect(await tickets(p.orderId, 'NO_DAILY_LOG', 'OPEN')).toHaveLength(0);
  });
});

describe('T-298 · Client update due', () => {
  it('reminds the holder at 2 days and the Sales Lead at 3 days, once each, and a Client message closes it', async () => {
    holdShifts.push(await holdProfile(prisma, nadia.id, profile));
    const p = await project('Client', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', lastLogAt: new Date() });
    const t0 = p.createdAt;
    await runSys(new Date(t0.getTime() + 47 * HOUR), p.projectId);
    expect(await tickets(p.orderId, 'CLIENT_UPDATE_DUE')).toHaveLength(0);
    const at48 = new Date(t0.getTime() + 48 * HOUR + MIN);
    for (let i = 0; i < 2; i += 1) {
      await runSys(at48, p.projectId);
      await runTimers(at48, p.projectId);
    }
    const [t] = await tickets(p.orderId, 'CLIENT_UPDATE_DUE', 'OPEN');
    expect((await steps(t.id)).map((s) => s.step)).toEqual(['REMINDER']);
    const bell = await bells(nadia.id, t.id);
    expect(bell).toHaveLength(1);
    expect(bell[0].payload).toMatchObject({ text: `Client ${tag} has had no update for 2 days`, title: 'Client update due' });

    const at72 = new Date(t0.getTime() + 72 * HOUR + MIN);
    await runTimers(at72, p.projectId);
    await runTimers(at72, p.projectId);
    expect(await bells(lina.id, t.id)).toHaveLength(1);
    expect((await bells(lina.id, t.id))[0].payload).toMatchObject({ text: `Client ${tag} has had no update for 3 days` });

    const res = await request(app).post(`/api/v1/work/projects/${p.projectId}/items`).set(auth(nadia.id)).send({ kind: 'CLIENT_MESSAGE', body: 'Client says the colours look right' });
    expect(res.status).toBe(200);
    const closed = await tickets(p.orderId, 'CLIENT_UPDATE_DUE');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ status: 'CLOSED', closedById: nadia.id });
  });

  it('with nobody holding the profile it goes to the Sales Lead', async () => {
    await dropHolds(prisma, [nadia.id], []);
    const p = await project('Nohold', { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', lastLogAt: new Date() });
    const at48 = new Date(p.createdAt.getTime() + 48 * HOUR + MIN);
    await runSys(at48, p.projectId);
    await runTimers(at48, p.projectId);
    const [t] = await tickets(p.orderId, 'CLIENT_UPDATE_DUE', 'OPEN');
    expect(await bells(lina.id, t.id)).toHaveLength(1);
    expect(await bells(nadia.id, t.id)).toHaveLength(0);
  });
});
