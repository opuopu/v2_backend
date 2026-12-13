import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-298 / ADR 0060 §6.2, v4 UI wording 3.8: Needs attention for the Ops Lead's teams with a reason on each order
// (Late, Deadline today, No log for 48 h, Sales not answering) and the teams' open system tickets with their age;
// Escalate to Sales Lead (loud, rate limited, audited) and Ask Sales (to the holder and the Sales Lead).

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
import { dhakaDay } from '../../src/modules/Ticket/ticket.owner';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `NA-${tag}-${name}`, fullName: name, email: `na-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
let imran: U, rakib: U, opsMgr: U, otherHead: U, nadia: U, lina: U, otherSalesLead: U, admin: U, viewer: U;
const units: string[] = [];
const projects: string[] = [];
const holdShifts: string[] = [];
let crafters = '';
let otherOps = '';
let profile = '';
let sourceId = '';
const orders: Record<string, string> = {};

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
const project = async (name: string, teamId: string, order: { deadlineAt?: Date; opsStage?: 'TODO' | 'IN_PROGRESS' }) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `NA-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `na_${tag}`, profileId: profile, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects.push(id);
  const o = await prisma.order.create({
    data: { projectId: id, orderKey: `NA-${tag}-${name}`, orderNumber: `${name}-1`, kamStatus: 'WIP', deliveredByTeamId: teamId, assigneeId: teamId === crafters ? rakib.id : null, opsStage: order.opsStage ?? 'IN_PROGRESS', deadlineAt: order.deadlineAt ?? null },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: o.id } });
  orders[name] = o.id;
  return { projectId: id, orderId: o.id };
};

beforeAll(async () => {
  [imran, rakib, opsMgr, otherHead, nadia, lina, otherSalesLead, admin, viewer] = await Promise.all([
    mk('Imran'), mk('Rakib'), mk('Opsmgr'), mk('Otherhead'), mk('Nadia'), mk('Lina'), mk('Othersales'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  const otherSales = await unit('Other sales', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rakib.id, unitId: crafters },
      { userId: opsMgr.id, unitId: opsLine, position: 'HEAD' },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
      { userId: otherSalesLead.id, unitId: otherSales, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profile = (await prisma.profile.create({ data: { name: `na_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `na ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  await project('Late', crafters, { deadlineAt: new Date(now - 2 * HOUR) });
  await project('Today', crafters, { deadlineAt: new Date(dhakaDay(new Date()).getTime() + 18 * HOUR - 60_000) });
  const quiet = await project('Quiet', crafters, { deadlineAt: new Date(now + 10 * 24 * HOUR) });
  await prisma.ticket.create({ data: { projectId: quiet.projectId, orderId: quiet.orderId, type: 'NO_DAILY_LOG', ownerSide: 'OPERATION', openedAt: new Date(now - 25 * HOUR) } });
  const waiting = await project('Waiting', crafters, { deadlineAt: new Date(now + 10 * 24 * HOUR) });
  const ri = await prisma.ticket.create({ data: { projectId: waiting.projectId, orderId: waiting.orderId, type: 'REQUEST_INFO', ownerSide: 'SALES', profileId: profile, openedAt: new Date(now - 4 * HOUR) }, select: { id: true } });
  await prisma.ticketStep.create({ data: { ticketId: ri.id, step: 'REMINDER', firedAt: new Date(now - HOUR) } });
  await project('Fine', crafters, { deadlineAt: new Date(now + 10 * 24 * HOUR) });
  await project('Elsewhere', otherOps, { deadlineAt: new Date(now - 2 * HOUR) });
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `NA-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: projects } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ticketIds, ...Object.values(orders)] } }, { actorId: { in: userIds } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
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

const list = (as: U, q = '') => request(app).get(`/api/v1/work/needs-attention${q}`).set(auth(as.id));
const escalate = (as: U, orderId: string) => request(app).post(`/api/v1/work/orders/${orderId}/escalate-sales`).set(auth(as.id));
const ask = (as: U, orderId: string, text = 'Is the client sending the logo?') => request(app).post(`/api/v1/work/orders/${orderId}/ask-sales`).set(auth(as.id)).send({ text });
type Row = { orderId: string; reasons: { code: string; label: string }[]; tickets: { type: string; ageMinutes: number }[] };
const reasonsOf = (rows: Row[], name: string) => rows.find((r) => r.orderId === orders[name])?.reasons.map((x) => x.label) ?? null;

describe('T-298 · Needs attention', () => {
  it('gives each reason on the Lead team orders, and nothing for a fine order or another team', async () => {
    const res = await list(imran, `?teamId=${crafters}`);
    expect(res.status).toBe(200);
    const rows = res.body.data.orders as Row[];
    expect(reasonsOf(rows, 'Late')).toEqual(['Late']);
    expect(reasonsOf(rows, 'Today')).toEqual(['Deadline today']);
    expect(reasonsOf(rows, 'Quiet')).toEqual(['No log for 48 h']);
    expect(reasonsOf(rows, 'Waiting')).toEqual(['Sales not answering']);
    expect(reasonsOf(rows, 'Fine')).toBeNull();
    expect(reasonsOf(rows, 'Elsewhere')).toBeNull();
    // The open system tickets of the team, with their age.
    const sys = res.body.data.systemTickets as { orderId: string; name: string; ageMinutes: number }[];
    const quiet = sys.find((t) => t.orderId === orders.Quiet);
    expect(quiet).toMatchObject({ name: 'No daily log' });
    expect(quiet!.ageMinutes).toBeGreaterThanOrEqual(25 * 60 - 1);
    expect(sys.some((t) => t.orderId === orders.Waiting)).toBe(false);
  });

  it('the Operation Manager and Super Admin see it; the other team Lead sees only their team', async () => {
    expect(reasonsOf((await list(opsMgr, `?teamId=${crafters}`)).body.data.orders, 'Late')).toEqual(['Late']);
    expect((await list(admin, `?teamId=${crafters}`)).status).toBe(200);
    const other = await list(otherHead);
    expect(other.status).toBe(200);
    expect(reasonsOf(other.body.data.orders, 'Elsewhere')).toEqual(['Late']);
    expect(reasonsOf(other.body.data.orders, 'Late')).toBeNull();
    expect((await list(otherHead, `?teamId=${crafters}`)).status).toBe(403);
  });

  it('refuses a member, Sales and a Viewer', async () => {
    for (const u of [rakib, nadia, lina, viewer]) expect((await list(u)).status).toBe(403);
  });
});

describe('T-298 · Escalate to Sales Lead', () => {
  it('refuses a member, another team Lead, Sales and a Viewer', async () => {
    for (const u of [rakib, otherHead, nadia, lina, viewer]) expect((await escalate(u, orders.Waiting)).status).toBe(403);
  });

  it('reaches only the profile Sales Lead, loud, with a log line and an audit row, then is rate limited', async () => {
    const res = await escalate(imran, orders.Waiting);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Sent to the Sales Lead.');
    const toLina = await prisma.notification.findMany({ where: { recipientId: lina.id, type: 'TICKET_ESCALATED', payload: { path: ['orderId'], equals: orders.Waiting } }, select: { payload: true } });
    expect(toLina).toHaveLength(1);
    expect(toLina[0].payload).toMatchObject({ text: `Imran needs an answer on Waiting ${tag}`, title: `Escalated · Waiting ${tag}`, delivery: 'escalation' });
    for (const u of [otherSalesLead, nadia, rakib]) expect(await prisma.notification.count({ where: { recipientId: u.id, type: 'TICKET_ESCALATED' } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders.Waiting, action: 'ESCALATE', actorId: imran.id } })).toBe(1);
    const line = await prisma.workEvent.findFirst({ where: { orderId: orders.Waiting, type: 'TICKET_ESCALATED' }, select: { meta: true } });
    expect((line?.meta as { line: string }).line).toBe('Escalated to Lina by Imran');

    const again = await escalate(opsMgr, orders.Waiting);
    expect(again.status).toBe(429);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders.Waiting, action: 'ESCALATE' } })).toBe(1);
  });
});

describe('T-298 · Ask Sales', () => {
  it('refuses a member, another team Lead, Sales and a Viewer', async () => {
    for (const u of [rakib, otherHead, nadia, lina, viewer]) expect((await ask(u, orders.Fine)).status).toBe(403);
  });

  it('posts the question to the holder and the Sales Lead, with an audit row', async () => {
    const res = await ask(imran, orders.Fine);
    expect(res.status).toBe(201);
    expect([...res.body.data.sentTo].sort()).toEqual([lina.id, nadia.id].sort());
    const item = await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId }, select: { kind: true, fromSide: true, body: true, orderId: true } });
    expect(item).toMatchObject({ kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: 'Is the client sending the logo?', orderId: orders.Fine });
    const bell = await prisma.notification.findFirst({ where: { recipientId: nadia.id, itemId: res.body.data.itemId }, select: { payload: true } });
    expect(bell?.payload).toMatchObject({ text: `Imran asks about order #Fine-1 on Fine ${tag}: Is the client sending the logo?`, title: `Fine ${tag} · Question from Ops` });
    expect(await prisma.notification.count({ where: { recipientId: otherSalesLead.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders.Fine, action: 'CREATE', actorId: imran.id } })).toBe(1);
    expect((await ask(imran, orders.Fine, ' ')).status).toBe(422);
  });
});
