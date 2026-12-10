import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// T-337: FEATURE_CLIENT_UPDATES and FEATURE_AI, each in both states. Off: no Client update due box, count, notice,
// button or job, and every AI route answers 403 FEATURE_OFF with nothing queued in the background. On: all of it is
// back with no other change. The suite runs with both on (tests/setup-env.ts); each test here flips the live switch.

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
import type { Actor } from '../../src/authz/types';
import { features, FEATURE_OFF } from '../../src/config/features';
import { prisma } from '../../src/lib/prisma';
import { queueHandoverNote } from '../../src/modules/Ai/features/handoverNote';
import { runSystemTickets } from '../../src/modules/Ticket/ticket.system';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `FF-${tag}-${name}`, fullName: name, email: `ff-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let lina: U, nadia: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const holdShifts: string[] = [];
let profileId = '';
let sourceId = '';
let opsTeam = '';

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
const project = async (name: string, createdAt: Date) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `FF-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `ff_${tag}`, profileId, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: opsTeam, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: { projectId: id, orderKey: `FF-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: opsTeam, opsStage: 'IN_PROGRESS', priority: 'MEDIUM', createdAt },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
};

beforeAll(async () => {
  [lina, nadia, admin] = await Promise.all([mk('Lina'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  opsTeam = await unit('Ops team', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  const salesTeam = await unit('Sales team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `ff_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ff ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  // Due: an open Client update due row. Fresh: no client update for 5 days, so the job would open one.
  await project('Due', new Date());
  await project('Fresh', new Date(Date.now() - 5 * DAY));
  await prisma.ticket.create({
    data: { projectId: projects.Due, orderId: orders.Due, type: 'CLIENT_UPDATE_DUE', status: 'OPEN', ownerSide: 'SALES', profileId, openedAt: new Date(Date.now() - 2 * HOUR) },
  });
  // Due's thread waits on Sales, so Sent to client would show for Nadia.
  await prisma.threadTurn.create({ data: { projectId: projects.Due, side: 'SALES', since: new Date(Date.now() - HOUR) } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profileId));
  // Three unread notices: a Client update due reminder, a turn reminder (no ticket type) and a plain one.
  await prisma.notification.createMany({
    data: [
      { recipientId: nadia.id, type: 'TICKET_REMINDER', payload: { ticketType: 'CLIENT_UPDATE_DUE', text: 'update due' } },
      { recipientId: nadia.id, type: 'TICKET_REMINDER', payload: { text: 'turn reminder' } },
      { recipientId: nadia.id, type: 'TICKET_ESCALATED', payload: { ticketType: 'CLIENT_ISSUE', text: 'issue escalated' } },
    ],
  });
});

afterEach(() => {
  features.clientUpdates = true;
  features.ai = true;
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = [lina.id, nadia.id, admin.id];
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await dropHolds(prisma, [nadia.id], holdShifts);
  await prisma.threadTurn.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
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

describe('T-337 · the switches reach the frontend', () => {
  it('sends both switches on /auth/me/access', async () => {
    expect((await get(nadia, '/auth/me/access')).body.data.features).toEqual({ clientUpdates: true, ai: true, dailyLog: true });
    features.clientUpdates = false;
    features.ai = false;
    expect((await get(nadia, '/auth/me/access')).body.data.features).toEqual({ clientUpdates: false, ai: false, dailyLog: true });
  });
});

describe('T-337 · FEATURE_CLIENT_UPDATES', () => {
  it('on: the Client update due row is in the box, its list, the badge and the Lead station table', async () => {
    const desk = (await get(nadia, '/work/sales-desk')).body.data;
    expect(desk.counts.clientUpdatesDue).toBe(1);
    expect(desk.clientUpdatesDue.map((t: { projectId: string }) => t.projectId)).toEqual([projects.Due]);
    expect((await get(nadia, '/work/counts')).body.data.sales.clientUpdatesDue).toBe(1);
    const lead = (await get(lina, '/work/sales-lead-desk')).body.data;
    expect(lead.counts.clientUpdatesDue).toBe(1);
    expect(lead.stations.reduce((n: number, s: { updatesDue: number }) => n + s.updatesDue, 0)).toBe(1);
  });

  it('off: no box, list, badge or station figure counts it', async () => {
    features.clientUpdates = false;
    const desk = (await get(nadia, '/work/sales-desk')).body.data;
    expect(desk.counts.clientUpdatesDue).toBe(0);
    expect(desk.clientUpdatesDue).toEqual([]);
    expect((await get(nadia, '/work/counts')).body.data.sales.clientUpdatesDue).toBe(0);
    const lead = (await get(lina, '/work/sales-lead-desk')).body.data;
    expect(lead.counts.clientUpdatesDue).toBe(0);
    expect(lead.stations.every((s: { updatesDue: number }) => s.updatesDue === 0)).toBe(true);
    expect((await get(nadia, '/work/my-tickets')).body.data.remindersToday).toBe(0);
  });

  it('hides Sent to client and refuses it and Mark client updated with FEATURE_OFF while off', async () => {
    expect((await get(nadia, `/work/projects/${projects.Due}/work-stage`)).body.data.turn.canSendToClient).toBe(true);
    features.clientUpdates = false;
    expect((await get(nadia, `/work/projects/${projects.Due}/work-stage`)).body.data.turn.canSendToClient).toBe(false);
    const sent = await post(nadia, `/work/projects/${projects.Due}/turn`, { action: 'SENT_TO_CLIENT' });
    expect(sent.status).toBe(403);
    expect(sent.body.code).toBe(FEATURE_OFF);
    const marked = await post(nadia, `/work/projects/${projects.Due}/client-updated`);
    expect(marked.status).toBe(403);
    expect(marked.body.code).toBe(FEATURE_OFF);
    // Nothing changed on the thread.
    expect((await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: projects.Due } })).side).toBe('SALES');
  });

  it('leaves the Client update due notices out of the Activity list and badge while off', async () => {
    expect((await get(nadia, '/notifications/unread-count')).body.data).toMatchObject({ count: 3 });
    features.clientUpdates = false;
    expect((await get(nadia, '/notifications/unread-count')).body.data).toMatchObject({ count: 2 });
    const texts = ((await get(nadia, '/notifications')).body.data as { payload: { text: string } }[]).map((n) => n.payload.text).sort();
    expect(texts).toEqual(['issue escalated', 'turn reminder']);
  });

  it('the job opens no Client update due row while off, and opens it once on', async () => {
    const since = new Date(Date.now() - 10 * DAY);
    const count = () => prisma.ticket.count({ where: { projectId: projects.Fresh, type: 'CLIENT_UPDATE_DUE' } });
    features.clientUpdates = false;
    await runSystemTickets(new Date(), { projectIds: [projects.Fresh], since });
    expect(await count()).toBe(0);
    features.clientUpdates = true;
    await runSystemTickets(new Date(), { projectIds: [projects.Fresh], since });
    expect(await count()).toBe(1);
  });
});

describe('T-337 · FEATURE_AI', () => {
  it('off: every AI route answers 403 FEATURE_OFF', async () => {
    features.ai = false;
    for (const res of [await get(nadia, '/ai/status'), await get(admin, '/ai/settings'), await post(nadia, '/ai/runs', { feature: 'clientUpdate', projectId: projects.Due })]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(FEATURE_OFF);
    }
  });

  it('on: the AI routes answer again', async () => {
    const res = await get(nadia, '/ai/status');
    expect(res.status).toBe(200);
    expect(res.body.code).toBeUndefined();
  });

  it('queues no handover note while off', async () => {
    features.ai = false;
    const before = await prisma.aiResult.count({ where: { userId: nadia.id } });
    expect(await queueHandoverNote({ id: nadia.id } as Actor, [profileId])).toBeNull();
    expect(await prisma.aiResult.count({ where: { userId: nadia.id } })).toBe(before);
  });
});
