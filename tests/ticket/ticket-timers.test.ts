import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-291 / ADR 0060 §6.2: the minute job fires each reminder and escalation once, at its hour (from app_settings, read
// on every run), to the owner at that moment or the next person in the ticket table. The clock is the `now` passed
// to the job. Ticket hours: read for Leads and above, update for Super Admin only.

const sent = vi.hoisted(() => [] as { ids: string[]; event: Record<string, unknown> }[]);

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: unknown) => {
    sent.push({ ids, event: event as Record<string, unknown> });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import { TURN_TIMERS } from '../../src/config/turn';
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { runTicketTimerJob } from '../../src/modules/Ticket/ticket.timer.service';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `TT-${tag}-${name}`, fullName: name, email: `tt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rakib: U, imran: U, opsMgr: U, nadia: U, tanvir: U, lina: U, admin: U, viewer: U;
const units: string[] = [];
const sources: string[] = [];
const holdShifts: string[] = [];
let harbor = '';
let profile = '';
let crafters = '';
let currentOrder = '';
const RD_KEYS = ['sla.requestDelivery.reminderHours', 'sla.requestDelivery.escalation1Hours'];
let savedSettings: { key: string; value: unknown }[] = [];

const HOUR = 3600_000;
const MIN = 60_000;
const at = (t0: Date, ms: number) => new Date(t0.getTime() + ms);
const run = (now: Date) => runTicketTimerJob(now, { projectIds: [harbor] });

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

beforeAll(async () => {
  [rakib, imran, opsMgr, nadia, tanvir, lina, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Imran'), mk('Opsmgr'), mk('Nadia'), mk('Tanvir'), mk('Lina'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const teamA = await unit('Sales Team A', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: opsMgr.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profileName = `tt_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `tt ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `TT-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  currentOrder = (await prisma.order.create({ data: { projectId: harbor, orderKey: `TT-${tag}-1`, orderNumber: `TT-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: currentOrder, name: `Harbor ${tag}` } });
  savedSettings = (await prisma.appSetting.findMany({ where: { key: { in: RD_KEYS } }, select: { key: true, value: true } })).map((r) => ({ key: r.key, value: r.value }));
});

const restoreSettings = async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: RD_KEYS } } });
  for (const s of savedSettings) await prisma.appSetting.create({ data: { key: s.key, value: s.value as number } });
};

afterAll(async () => {
  await restoreSettings();
  await dropHolds(prisma, [nadia.id, tanvir.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `TT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entity: 'TICKET', entityId: { in: ticketIds } }, { actorId: { in: userIds } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const setHolder = async (who: U | null) => {
  await prisma.profileHold.updateMany({ where: { profileId: profile, endedAt: null }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER' } });
  if (who) holdShifts.push(await holdProfile(prisma, who.id, profile));
};

beforeEach(async () => {
  await prisma.ticket.updateMany({ where: { projectId: harbor, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
  await prisma.order.update({ where: { id: currentOrder }, data: { assigneeId: null, deliveredByTeamId: crafters } });
  await setHolder(nadia);
  sent.length = 0;
});

const SALES_TYPES = new Set(['REQUEST_INFO', 'REQUEST_DELIVERY']);
const open = async (type: 'REQUEST_INFO' | 'CLIENT_ISSUE' | 'REQUEST_DELIVERY' | 'CLIENT_WANTS_UPDATE', firstHours: number) => {
  const t0 = new Date(Math.floor(Date.now() / MIN) * MIN);
  const sales = SALES_TYPES.has(type);
  const t = await prisma.ticket.create({
    data: { projectId: harbor, orderId: currentOrder, type, ownerSide: sales ? 'SALES' : 'OPERATION', profileId: sales ? profile : null, openedAt: t0, dueAt: at(t0, firstHours * HOUR) },
    select: { id: true },
  });
  return { id: t.id, t0 };
};

const stepsOf = (ticketId: string) => prisma.ticketStep.findMany({ where: { ticketId }, select: { step: true }, orderBy: { firedAt: 'asc' } });
const linesOf = async (ticketId: string) =>
  (await prisma.workEvent.findMany({ where: { projectId: harbor, type: { in: ['TICKET_REMINDER', 'TICKET_ESCALATED'] } }, select: { meta: true }, orderBy: { id: 'asc' } }))
    .map((e) => e.meta as Record<string, unknown>)
    .filter((m) => m.ticketId === ticketId)
    .map((m) => m.line);
const noticesOf = (ticketId: string) =>
  prisma.notification.findMany({ where: { projectId: harbor }, select: { recipientId: true, type: true, payload: true }, orderBy: { createdAt: 'asc' } }).then((rows) =>
    rows.filter((r) => (r.payload as Record<string, unknown>).ticketId === ticketId),
  );

describe('T-291 minute job: steps at their hour', () => {
  it('Request info: nothing before 3 h, one reminder to the holder at 3 h, one escalation to the Sales Lead at 12 h', async () => {
    const { id, t0 } = await open('REQUEST_INFO', 3);
    await run(at(t0, 3 * HOUR - MIN));
    expect(await stepsOf(id)).toEqual([]);

    await run(at(t0, 3 * HOUR));
    await run(at(t0, 3 * HOUR + MIN));
    expect((await stepsOf(id)).map((s) => s.step)).toEqual(['REMINDER']);
    expect(await linesOf(id)).toEqual(['Reminder sent to Nadia · 3 h']);
    let n = await noticesOf(id);
    expect(n.map((x) => [x.recipientId, x.type])).toEqual([[nadia.id, 'TICKET_REMINDER']]);
    expect((n[0].payload as Record<string, unknown>).text).toBe(`Request info on Harbor ${tag} has waited 3 h. Reply now.`);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id } })).dueAt).toEqual(at(t0, 12 * HOUR));

    await run(at(t0, 12 * HOUR - MIN));
    expect(await stepsOf(id)).toHaveLength(1);
    sent.length = 0;
    await run(at(t0, 12 * HOUR));
    expect((await stepsOf(id)).map((s) => s.step)).toEqual(['REMINDER', 'ESCALATION_1']);
    expect(await linesOf(id)).toEqual(['Reminder sent to Nadia · 3 h', 'Escalated to Sales Lead · 12 h']);
    n = await noticesOf(id);
    const esc = n.filter((x) => x.type === 'TICKET_ESCALATED');
    expect(esc.map((x) => x.recipientId)).toContain(lina.id);
    expect((esc[0].payload as Record<string, unknown>).delivery).toBe('escalation');
    expect(sent.some((s) => s.event.type === 'sla.alert' && s.event.delivery === 'escalation' && s.ids.includes(lina.id))).toBe(true);
    const audit = await prisma.auditLog.findMany({ where: { entity: 'TICKET', entityId: id, action: 'ESCALATE' } });
    expect(audit).toHaveLength(1);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id } })).dueAt).toBeNull();
  });

  it('the reminder goes to the owner at that moment (after a take over, the new holder)', async () => {
    const { id, t0 } = await open('REQUEST_INFO', 3);
    await setHolder(tanvir);
    await run(at(t0, 3 * HOUR));
    expect(await linesOf(id)).toEqual(['Reminder sent to Tanvir · 3 h']);
    expect((await noticesOf(id)).map((x) => x.recipientId)).toEqual([tanvir.id]);
  });

  it('Client issue: reminder to the assignee at 1 h, then Ops Lead at 4 h, and nothing after (ADR 0070 §7)', async () => {
    // The Client issue hours come from the one turn config (src/config/turn.ts): reminder 1 h, escalation 4 h.
    const { reminderHours, escalationHours } = TURN_TIMERS.clientIssue;
    expect([reminderHours, escalationHours]).toEqual([1, 4]);
    await prisma.order.update({ where: { id: currentOrder }, data: { assigneeId: rakib.id } });
    const { id, t0 } = await open('CLIENT_ISSUE', reminderHours);
    await run(at(t0, reminderHours * HOUR - MIN));
    expect(await stepsOf(id)).toEqual([]);
    await run(at(t0, reminderHours * HOUR));
    await run(at(t0, escalationHours * HOUR));
    await run(at(t0, 24 * HOUR));
    await run(at(t0, 25 * HOUR));
    // No Operation Manager step any more: the Client issue ladder ends at the Ops Lead.
    expect((await stepsOf(id)).map((s) => s.step)).toEqual(['REMINDER', 'ESCALATION_1']);
    expect(await linesOf(id)).toEqual(['Reminder sent to Rakib · 1 h', 'Escalated to Ops Lead · 4 h']);
    const n = await noticesOf(id);
    expect(n.map((x) => [x.recipientId, x.type])).toEqual([
      [rakib.id, 'TICKET_REMINDER'],
      [imran.id, 'TICKET_ESCALATED'],
    ]);
    expect(await prisma.auditLog.count({ where: { entity: 'TICKET', entityId: id, action: 'ESCALATE' } })).toBe(1);
  });

  it('Client wants update uses the Client issue hours; with no assignee the reminder goes to the Ops Lead', async () => {
    const { id, t0 } = await open('CLIENT_WANTS_UPDATE', 4);
    await run(at(t0, 4 * HOUR));
    await run(at(t0, 8 * HOUR));
    await run(at(t0, 24 * HOUR));
    expect(await linesOf(id)).toEqual(['Reminder sent to Imran · 4 h', 'Escalated to Ops Lead · 8 h', 'Escalated to Operation Manager · 24 h']);
  });

  it('Request delivery: reminder at 1 h, Sales Lead at 4 h', async () => {
    const { id, t0 } = await open('REQUEST_DELIVERY', 1);
    await run(at(t0, HOUR - MIN));
    expect(await stepsOf(id)).toEqual([]);
    await run(at(t0, HOUR));
    await run(at(t0, 4 * HOUR));
    expect(await linesOf(id)).toEqual(['Reminder sent to Nadia · 1 h', 'Escalated to Sales Lead · 4 h']);
  });

  it('a Sales ticket whose profile nobody holds goes to the Sales Lead at once', async () => {
    await setHolder(null);
    const { id, t0 } = await open('REQUEST_INFO', 3);
    await run(at(t0, MIN));
    expect((await stepsOf(id)).map((s) => s.step)).toEqual(['REMINDER']);
    expect(await linesOf(id)).toEqual(['Reminder sent to Lina · 1 min']);
    expect((await noticesOf(id)).map((x) => [x.recipientId, x.type])).toEqual([[lina.id, 'TICKET_REMINDER']]);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id } })).dueAt).toEqual(at(t0, 12 * HOUR));
  });

  it('a closed ticket fires nothing', async () => {
    const { id, t0 } = await open('REQUEST_INFO', 3);
    await prisma.ticket.update({ where: { id }, data: { status: 'CLOSED', closedAt: t0 } });
    await run(at(t0, 30 * HOUR));
    expect(await stepsOf(id)).toEqual([]);
    expect(await noticesOf(id)).toEqual([]);
  });
});

describe('T-291 each step fires once', () => {
  it('two overlapping runs (two workers) fire the step once', async () => {
    const { id, t0 } = await open('REQUEST_INFO', 3);
    const results = await Promise.all([run(at(t0, 3 * HOUR)), run(at(t0, 3 * HOUR)), run(at(t0, 3 * HOUR))]);
    expect(results.reduce((a, r) => a + r.fired, 0)).toBe(1);
    expect(await stepsOf(id)).toHaveLength(1);
    expect(await linesOf(id)).toHaveLength(1);
    expect(await noticesOf(id)).toHaveLength(1);
  });
});

describe('T-291 ticket hours', () => {
  it('a changed setting moves the step of an open ticket', async () => {
    try {
      const { id, t0 } = await open('REQUEST_DELIVERY', 1);
      const res = await request(app).patch('/api/v1/tickets/hours').set(auth(admin.id)).send({ hours: { 'sla.requestDelivery.reminderHours': 2 } });
      expect(res.status).toBe(200);
      await run(at(t0, HOUR));
      expect(await stepsOf(id)).toEqual([]);
      expect((await prisma.ticket.findUniqueOrThrow({ where: { id } })).dueAt).toEqual(at(t0, 2 * HOUR));
      await run(at(t0, 2 * HOUR));
      expect(await linesOf(id)).toEqual(['Reminder sent to Nadia · 2 h']);
    } finally {
      await restoreSettings();
    }
  });

  it('read for Leads and above, update for Super Admin only, whole numbers 1 to 720 in order', async () => {
    try {
      expect((await request(app).get('/api/v1/tickets/hours').set(auth(lina.id))).status).toBe(200);
      const got = await request(app).get('/api/v1/tickets/hours').set(auth(admin.id));
      expect(got.status).toBe(200);
      expect(got.body.data.hours['sla.requestInfo.escalation1Hours']).toEqual(expect.any(Number));
      expect((await request(app).get('/api/v1/tickets/hours').set(auth(nadia.id))).status).toBe(403);

      const body = { hours: { 'sla.requestDelivery.reminderHours': 2 } };
      for (const who of [lina, nadia, imran, opsMgr, viewer]) {
        expect((await request(app).patch('/api/v1/tickets/hours').set(auth(who.id)).send(body)).status).toBe(403);
      }
      for (const bad of [0, 721, 2.5, '2', -1]) {
        expect((await request(app).patch('/api/v1/tickets/hours').set(auth(admin.id)).send({ hours: { 'sla.requestDelivery.reminderHours': bad } })).status).toBe(400);
      }
      expect((await request(app).patch('/api/v1/tickets/hours').set(auth(admin.id)).send({ hours: { 'sla.unknown.reminderHours': 2 } })).status).toBe(400);
      expect((await request(app).patch('/api/v1/tickets/hours').set(auth(admin.id)).send({ hours: {} })).status).toBe(400);
      // The reminder may not come after the escalation.
      expect((await request(app).patch('/api/v1/tickets/hours').set(auth(admin.id)).send({ hours: { 'sla.requestDelivery.reminderHours': 9 } })).status).toBe(400);

      const ok = await request(app).patch('/api/v1/tickets/hours').set(auth(admin.id)).send({ hours: { 'sla.requestDelivery.reminderHours': 2, 'sla.requestDelivery.escalation1Hours': 720 } });
      expect(ok.status).toBe(200);
      expect(ok.body.data.hours['sla.requestDelivery.escalation1Hours']).toBe(720);
      expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'sla.requestDelivery.reminderHours' } })).value).toBe(2);
      const audit = await prisma.auditLog.findMany({ where: { entity: 'APP_SETTING', actorId: admin.id, entityId: { in: RD_KEYS } } });
      expect(audit.length).toBeGreaterThanOrEqual(1);
    } finally {
      await restoreSettings();
    }
  });
});
