import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-295 / ADR 0060 §6.5: the Ops stage follows the spec's table by itself, the Lead moves a card, and the board lists
// the Lead's teams' orders by stage. Every change writes STAGE_CHANGED and sends stage.changed with ids only.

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

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { afterCommit, dailyLogPosted, kamStageChanged, setOpsStage } from '../../src/modules/Work/work.stage';
import { dropHolds, holdProfile } from '../helpers/hold';
import { features } from '../../src/config/features';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OS-${tag}-${name}`, fullName: name, email: `os-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rakib: U, imran: U, manager: U, otherHead: U, lina: U, nadia: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
const holdShifts: string[] = [];
let crafters = '';
let otherOps = '';
let harbor = '';
let profile = '';
let order = '';
let otherOrder = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

beforeAll(async () => {
  [rakib, imran, manager, otherHead, lina, nadia, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Imran'), mk('Manager'), mk('Otherhead'), mk('Lina'), mk('Nadia'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
    ],
  });
  invalidateOrgTree();
  const profileName = `os_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `os ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `OS-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  otherOrder = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OS-${tag}-0`, orderNumber: `OS-${tag}-0`, kamStatus: 'WIP', deliveredByTeamId: otherOps }, select: { id: true } })).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OS-${tag}-1`, orderNumber: `OS-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `OS-${tag}-` } }, [rakib.id]);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'TICKET', entityId: { in: ticketIds } } });
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: [order, otherOrder] } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.ticket.updateMany({ where: { projectId: harbor, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
  await prisma.order.updateMany({
    where: { projectId: harbor },
    data: { opsStage: 'TODO', stageBeforeWaiting: null, kamStatus: 'WIP', lastLogAt: null, progress: null, assigneeId: null, checklistConfirmedAt: null },
  });
  await prisma.profileHold.updateMany({ where: { profileId: profile, endedAt: null }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER' } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } }); // the turn of the thread starts clear in each test
  sent.length = 0;
});

const send = (as: U, body: object) => request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send(body);
// T-333 / ADR 0070 §8: Request info no longer opens a ticket. The order waits on Sales until the turn leaves Sales,
// which a Sales reply does.
const salesReply = (as: U) => send(as, { kind: 'CLIENT_MESSAGE', body: 'Here is the client answer' });
const move = (as: U, orderId: string, stage: string) => request(app).post(`/api/v1/work/orders/${orderId}/stage`).set(auth(as.id)).send({ stage });
const boardOf = (as: U, q = '') => request(app).get(`/api/v1/work/board${q}`).set(auth(as.id));
const row = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
const lastStageLine = (orderId: string) => prisma.workEvent.findFirstOrThrow({ where: { orderId, type: 'STAGE_CHANGED' }, orderBy: { id: 'desc' } });
const stageEvents = () => sent.filter((s) => s.event.type === 'stage.changed');
const waitForStageEvent = (n = 1) => vi.waitFor(() => expect(stageEvents().length).toBeGreaterThanOrEqual(n), { timeout: 5000, interval: 50 });

/** The order has its member and a confirmed checklist. */
const ready = () => prisma.order.update({ where: { id: order }, data: { assigneeId: rakib.id, checklistConfirmedAt: new Date() } });

const askSales = async () => {
  const res = await send(rakib, { kind: 'ASK_FEEDBACK' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};

describe('T-295 · automatic changes', () => {
  it('a Daily log moves a To do order to In progress, once, with an auto log line', async () => {
    const first = await prisma.$transaction((tx) => dailyLogPosted(tx, order));
    expect(first).not.toBeNull();
    await first!.publish();
    expect((await row(order)).opsStage).toBe('IN_PROGRESS');
    const ev = await lastStageLine(order);
    expect(ev.actorId).toBeNull();
    expect(ev.meta).toMatchObject({ orderId: order, from: 'TODO', to: 'IN_PROGRESS', auto: true, line: 'Stage: To do → In progress' });
    expect(stageEvents()[0].event).toEqual({ type: 'stage.changed', orderId: order, projectId: harbor });
    expect(await prisma.$transaction((tx) => dailyLogPosted(tx, order))).toBeNull();
  });

  it('a Request info moves the order to Waiting on Sales; a Sales reply sends it back to the stored stage', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS' } });
    await askSales();
    expect(await row(order)).toMatchObject({ opsStage: 'WAITING_ON_SALES', stageBeforeWaiting: 'IN_PROGRESS' });
    expect((await lastStageLine(order)).meta).toMatchObject({ from: 'IN_PROGRESS', to: 'WAITING_ON_SALES', auto: true, line: 'Stage: In progress → Waiting on Sales' });
    await waitForStageEvent();
    expect(stageEvents()[0].event).toEqual({ type: 'stage.changed', orderId: order, projectId: harbor });
    expect(stageEvents()[0].ids).toContain(imran.id); // the team's Lead

    sent.length = 0;
    expect((await salesReply(nadia)).status).toBe(200);
    expect(await row(order)).toMatchObject({ opsStage: 'IN_PROGRESS', stageBeforeWaiting: null });
    expect((await lastStageLine(order)).meta).toMatchObject({ from: 'WAITING_ON_SALES', to: 'IN_PROGRESS', auto: true });
    await waitForStageEvent();
  });

  it('ADR 0102 §26: a message or a question never takes an order past its member and checklist', async () => {
    const steps: { assigneeId: string | null; checklistConfirmedAt: Date | null }[] = [{ assigneeId: null, checklistConfirmedAt: null }, { assigneeId: rakib.id, checklistConfirmedAt: null }];
    for (const data of steps) {
      await prisma.order.update({ where: { id: order }, data });
      expect((await send(imran, { kind: 'WORK_UPDATE', updateType: 'UPDATE', body: 'We have received the order' })).status).toBe(200);
      expect((await send(imran, { kind: 'ASK_FEEDBACK' })).status).toBe(200);
      expect((await row(order)).opsStage).toBe('TODO');
    }
    await ready();
    expect((await send(imran, { kind: 'WORK_UPDATE', updateType: 'UPDATE', body: 'We are working on it' })).status).toBe(200);
    expect((await row(order)).opsStage).toBe(features.dailyLog ? 'TODO' : 'IN_PROGRESS');
  });

  it('two Request infos in a row keep one wait on Sales until a Sales reply', async () => {
    await ready();
    const t0 = new Date();
    await askSales();
    await askSales();
    expect(await row(order)).toMatchObject({ opsStage: 'WAITING_ON_SALES', stageBeforeWaiting: 'TODO' });
    expect(await prisma.workEvent.count({ where: { orderId: order, type: 'STAGE_CHANGED', createdAt: { gte: t0 }, meta: { path: ['to'], equals: 'WAITING_ON_SALES' } } })).toBe(1);
    expect((await row(order)).opsStage).toBe('WAITING_ON_SALES');
    expect((await salesReply(nadia)).status).toBe(200);
    expect((await row(order)).opsStage).toBe('TODO');
  });

  it('a Daily log while waiting updates the stage to go back to', async () => {
    await ready();
    await askSales();
    expect(await prisma.$transaction((tx) => dailyLogPosted(tx, order))).toBeNull();
    expect(await row(order)).toMatchObject({ opsStage: 'WAITING_ON_SALES', stageBeforeWaiting: 'IN_PROGRESS' });
    expect((await salesReply(nadia)).status).toBe(200);
    expect((await row(order)).opsStage).toBe('IN_PROGRESS');
  });

  it('the stage function T-296 calls: QC and Delivery requested, only from the given stages, by a person', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS' } });
    const qc = await prisma.$transaction((tx) => setOpsStage(tx, { orderId: order, to: 'QC', actorId: rakib.id, byName: 'Rakib', onlyFrom: ['IN_PROGRESS'] }));
    expect(qc).toMatchObject({ from: 'IN_PROGRESS', to: 'QC' });
    expect((await lastStageLine(order))).toMatchObject({ actorId: rakib.id, meta: expect.objectContaining({ line: 'Stage: In progress → QC by Rakib' }) });
    expect(await prisma.$transaction((tx) => setOpsStage(tx, { orderId: order, to: 'DELIVERY_REQUESTED', actorId: imran.id, onlyFrom: ['IN_PROGRESS'] }))).toBeNull();
    const dr = await prisma.$transaction((tx) => setOpsStage(tx, { orderId: order, to: 'DELIVERY_REQUESTED', actorId: imran.id, byName: 'Imran', onlyFrom: ['QC'] }));
    expect(dr?.to).toBe('DELIVERY_REQUESTED');
    // Done never comes from this function.
    expect(await prisma.$transaction((tx) => setOpsStage(tx, { orderId: order, to: 'DONE', actorId: null }))).toBeNull();
  });

  it('a rolled-back change sends no event', async () => {
    const later = afterCommit();
    await expect(
      prisma.$transaction(async (tx) => {
        later.add(await setOpsStage(tx, { orderId: order, to: 'QC', actorId: null }));
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    // The caller's send never runs after a failed $transaction; nothing was queued anywhere else either.
    await new Promise((r) => setTimeout(r, 100));
    expect(stageEvents()).toHaveLength(0);
    expect((await row(order)).opsStage).toBe('TODO');
  });

  // T-325: KAM Delivered sets Delivered, Cancelled sets Done; both through setOpsStage.
  for (const [status, to] of [['DELIVERED', 'DELIVERED'], ['CANCELLED', 'DONE']] as const) {
    it(`KAM ${status} sets ${to} (through setOpsStage), logs it, and the card leaves the board`, async () => {
      await prisma.order.update({ where: { id: order }, data: { opsStage: 'WAITING_ON_SALES', stageBeforeWaiting: 'IN_PROGRESS' } });
      const later = afterCommit();
      await prisma.$transaction(async (tx) => {
        // The same update work.orderSync.ts makes, then its added call.
        await tx.order.update({ where: { id: order }, data: { kamStatus: status } });
        later.add(await kamStageChanged(tx, order, to, new Date()));
      });
      await later.send();
      expect(await row(order)).toMatchObject({ opsStage: to, stageBeforeWaiting: null });
      expect((await lastStageLine(order)).meta).toMatchObject({ from: 'WAITING_ON_SALES', to, auto: true });
      await waitForStageEvent();
      const b = await boardOf(imran);
      expect(b.status).toBe(200);
      const ids = (b.body.data.columns as { cards: { orderId: string }[] }[]).flatMap((c) => c.cards.map((x) => x.orderId));
      expect(ids).not.toContain(order);
      // A Request info on a Delivered or Done order changes nothing.
      await askSales();
      expect((await row(order)).opsStage).toBe(to);
    });
  }
});

describe('T-295 · the Lead moves a card', () => {
  it('the Lead moves To do → In progress: log line, audit row, event', async () => {
    const res = await move(imran, order, 'IN_PROGRESS');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('Moved to In progress.');
    expect((await row(order)).opsStage).toBe('IN_PROGRESS');
    const ev = await lastStageLine(order);
    expect(ev.actorId).toBe(imran.id);
    expect(ev.meta).toMatchObject({ from: 'TODO', to: 'IN_PROGRESS', line: 'Stage: To do → In progress by Imran' });
    expect((ev.meta as Record<string, unknown>).auto).toBeUndefined();
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'ORDER', entityId: order }, orderBy: { id: 'desc' } });
    expect(audit).toMatchObject({ action: 'STAGE_CHANGE', actorId: imran.id });
    expect(stageEvents()[0]).toMatchObject({ event: { type: 'stage.changed', orderId: order, projectId: harbor } });
  });

  it('the Operation Manager and Super Admin may move it', async () => {
    expect((await move(manager, order, 'QC')).status).toBe(200);
    expect((await move(admin, order, 'IN_PROGRESS')).status).toBe(200);
  });

  it('refused for a member, another team’s Lead, Sales and a Viewer', async () => {
    for (const who of [rakib, otherHead, lina, nadia, viewer]) {
      const res = await move(who, order, 'IN_PROGRESS');
      expect(res.status, JSON.stringify(res.body)).toBe(403);
    }
    expect((await row(order)).opsStage).toBe('TODO');
  });

  it('the Lead’s backup standing in today may move a card and read the board; not once the dates end', async () => {
    const day = new Date(`${new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const b = await prisma.leadBackup.create({ data: { teamId: crafters, leadId: imran.id, backupUserId: rakib.id, awayFrom: day, awayTo: day, createdById: imran.id }, select: { id: true } });
    try {
      expect((await move(rakib, order, 'IN_PROGRESS')).status).toBe(200);
      expect((await boardOf(rakib)).status).toBe(200);
    } finally {
      await prisma.leadBackup.delete({ where: { id: b.id } });
    }
    expect((await move(rakib, order, 'QC')).status).toBe(403);
  });

  it('a move to Delivery requested or Done by hand is refused; the same stage too', async () => {
    const dr = await move(imran, order, 'DELIVERY_REQUESTED');
    expect(dr.status).toBe(422);
    expect(dr.body.message).toBe('Use QC pass to request delivery.');
    expect((await move(imran, order, 'DONE')).status).toBe(422);
    const same = await move(imran, order, 'TODO');
    expect(same.status).toBe(409);
    expect(same.body.message).toBe('Already in To do.');
    expect((await move(imran, order, 'NOPE')).status).toBe(400);
  });
});

describe('T-295 · board', () => {
  it('lists only the caller’s teams, by stage, with client, assignee, progress and time since the last log', async () => {
    const at = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS', assigneeId: rakib.id, progress: 60, lastLogAt: at } });
    const res = await boardOf(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const cols = res.body.data.columns as { stage: string; label: string; cards: Record<string, unknown>[] }[];
    expect(cols.map((c) => c.label)).toEqual(['To do', 'In progress', 'Waiting on Sales', 'QC', 'QC failed', 'Delivery requested', 'Revision']);
    const all = cols.flatMap((c) => c.cards);
    expect(all.map((c) => c.orderId)).not.toContain(otherOrder);
    const card = cols[1].cards.find((c) => c.orderId === order);
    expect(card).toMatchObject({ client: `Harbor ${tag}`, assignee: { id: rakib.id, name: 'Rakib' }, progress: 60 });
    expect(card?.minutesSinceLastLog).toBeGreaterThanOrEqual(299);

    const other = await boardOf(otherHead);
    const otherIds = (other.body.data.columns as { cards: { orderId: string }[] }[]).flatMap((c) => c.cards.map((x) => x.orderId));
    expect(otherIds).toContain(otherOrder);
    expect(otherIds).not.toContain(order);
  });

  it('refused for a member, Sales and a Viewer', async () => {
    for (const who of [rakib, lina, viewer]) expect((await boardOf(who)).status).toBe(403);
  });
});
