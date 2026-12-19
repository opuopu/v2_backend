import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-296 / ADR 0060 §6: Submit for QC (assignee only, QC_WAITING for the Lead), QC pass (Lead, Operation Manager,
// Super Admin or the away backup; checklist required; REQUEST_DELIVERY for the holder), Send back (notes required).
// Also the T-295 follow-ups (first Daily log → In progress, after-commit stage events) and T-297 (the away backup
// assigns, moves cards and passes QC only inside the dates).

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
import { closeOrderTickets } from '../../src/modules/Ticket/ticket.service';
import { afterCommit, setOpsStage } from '../../src/modules/Work/work.stage';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `QC-${tag}-${name}`, fullName: name, email: `qc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rakib: U, sumi: U, imran: U, manager: U, otherHead: U, lina: U, nadia: U, admin: U, viewer: U;
const units: string[] = [];
const sources: string[] = [];
const holdShifts: string[] = [];
let crafters = '';
let harbor = '';
let profile = '';
let order = '';

const DAY = 24 * 3600_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = () => new Date(`${new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10)}T00:00:00.000Z`);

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
  [rakib, sumi, imran, manager, otherHead, lina, nadia, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Sumi'), mk('Imran'), mk('Manager'), mk('Otherhead'), mk('Lina'), mk('Nadia'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other ops', 'TEAM', opsLine);
  const teamA = await unit('Sales Team A', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumi.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
    ],
  });
  invalidateOrgTree();
  const profileName = `qc_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `qc ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `QC-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `QC-${tag}-1`, orderNumber: `QC-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `QC-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  const backupIds = (await prisma.leadBackup.findMany({ where: { teamId: crafters }, select: { id: true } })).map((r) => r.id);
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ticketIds, ...backupIds, order] } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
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

beforeEach(async () => {
  await prisma.ticket.updateMany({ where: { projectId: harbor, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS', stageBeforeWaiting: null, kamStatus: 'WIP', lastLogAt: null, progress: null, assigneeId: rakib.id } });
  await prisma.profileHold.updateMany({ where: { profileId: profile, endedAt: null }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER' } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  sent.length = 0;
});

const submit = (as: U) => request(app).post(`/api/v1/work/orders/${order}/submit-qc`).set(auth(as.id)).send({});
const ALL = { matchesRequest: true, linksWork: true, checkedDevices: true, messageClear: true };
const pass = (as: U, checklist: object = ALL) => request(app).post(`/api/v1/work/orders/${order}/qc-pass`).set(auth(as.id)).send({ checklist });
const sendBack = (as: U, notes?: string) => request(app).post(`/api/v1/work/orders/${order}/send-back`).set(auth(as.id)).send(notes === undefined ? {} : { notes });
const move = (as: U, stage: string) => request(app).post(`/api/v1/work/orders/${order}/stage`).set(auth(as.id)).send({ stage });
const assign = (as: U, assigneeId: string) => request(app).post(`/api/v1/work/orders/${order}/assign`).set(auth(as.id)).send({ assigneeId });
const post = (as: U, body: object) => request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send(body);
const resolve = (as: U, id: string) => request(app).post(`/api/v1/tickets/${id}/resolve`).set(auth(as.id));
const stage = async () => (await prisma.order.findUniqueOrThrow({ where: { id: order } })).opsStage;
const openOf = (type: 'QC_WAITING' | 'REQUEST_DELIVERY') => prisma.ticket.findMany({ where: { orderId: order, type, status: 'OPEN' } });
const lastEvent = (type: 'STAGE_CHANGED' | 'QC_PASSED' | 'QC_SENT_BACK' | 'TICKET_OPENED' | 'TICKET_CLOSED') =>
  // 2026-12-14: the thread's own "Ticket opened" line (meta.type THREAD) is not one of the order's tickets.
  prisma.workEvent.findMany({ where: { projectId: harbor, type }, orderBy: { id: 'desc' } }).then((rows) => {
    const row = rows.find((r) => (r.meta as { type?: string } | null)?.type !== 'THREAD');
    if (!row) throw new Error(`No ${type} event`);
    return row;
  });
const noticeOf = (userId: string, type: string) => prisma.notification.findFirst({ where: { recipientId: userId, type }, orderBy: { id: 'desc' } });
const events = (type: string) => sent.filter((s) => s.event.type === type);
const waitFor = (type: string) => vi.waitFor(() => expect(events(type).length).toBeGreaterThan(0), { timeout: 5000, interval: 50 });
const inQc = async () => {
  const res = await submit(rakib);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  sent.length = 0;
};

describe('T-296 · Submit for QC', () => {
  it('the assignee submits: stage QC, log line, one QC_WAITING ticket for the Lead, notice and events', async () => {
    const res = await submit(rakib);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('Sent to your Lead for QC.');
    expect(await stage()).toBe('QC');
    expect((await lastEvent('STAGE_CHANGED')).meta).toMatchObject({ from: 'IN_PROGRESS', to: 'QC', line: 'Submitted for QC by Rakib' });
    const [t] = await openOf('QC_WAITING');
    expect(t).toMatchObject({ ownerSide: 'OPERATION', openedById: null, itemId: null });
    expect(t.dueAt!.getTime() - t.openedAt.getTime()).toBe(8 * 3600_000); // sla.qcWaiting.escalation1Hours
    expect((await lastEvent('TICKET_OPENED')).meta).toMatchObject({ type: 'QC_WAITING', line: 'QC waiting ticket opened for Imran' });
    const n = await noticeOf(imran.id, 'QC_WAITING');
    expect((n?.payload as { text: string }).text).toBe(`Rakib submitted Harbor ${tag} #QC-${tag}-1 for QC`);
    await waitFor('stage.changed');
    await waitFor('ticket.opened');

    // One open QC_WAITING per order: a second submit is refused and opens nothing.
    const again = await submit(rakib);
    expect(again.status).toBe(409);
    expect(again.body.message).toBe('This order is already in QC.');
    expect(await openOf('QC_WAITING')).toHaveLength(1);
  });

  it('refused for a helper, another member, Sales roles, the Lead and a Viewer', async () => {
    await prisma.projectHelper.create({ data: { projectId: harbor, userId: sumi.id, addedById: imran.id } });
    for (const u of [sumi, imran, lina, nadia, viewer]) expect((await submit(u)).status).toBe(403);
    expect(await stage()).toBe('IN_PROGRESS');
    expect(await openOf('QC_WAITING')).toHaveLength(0);
  });

  it('the assignee posting a Daily log while in QC does not close QC waiting, and the owner cannot Resolve it', async () => {
    await inQc();
    const r = await post(rakib, { kind: 'DAILY_LOG', body: 'Still polishing the files', progress: 90 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const [t] = await openOf('QC_WAITING');
    expect(t).toBeDefined();
    expect((await resolve(rakib, t.id)).status).toBe(403);
  });
});

describe('T-296 · QC pass', () => {
  it('the Lead passes with every item ticked: Delivery requested, QC_PASSED, audit, Request delivery for the holder', async () => {
    await inQc();
    const res = await pass(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('Passed. Sales has been asked to deliver.');
    expect(await stage()).toBe('DELIVERY_REQUESTED');
    expect((await lastEvent('QC_PASSED')).meta).toMatchObject({ orderId: order, checklist: ALL, line: 'QC passed by Imran' });
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: order, action: 'QC_PASS', actorId: imran.id } })).toBe(1);
    expect(await openOf('QC_WAITING')).toHaveLength(0);
    const [rd] = await openOf('REQUEST_DELIVERY');
    expect(rd).toMatchObject({ ownerSide: 'SALES', profileId: profile, openedById: imran.id });
    expect(res.body.data.ownerId).toBe(nadia.id);
    const n = await noticeOf(nadia.id, 'REQUEST_DELIVERY');
    expect((n?.payload as { text: string }).text).toBe(`Harbor ${tag} #QC-${tag}-1 passed QC. Deliver it to the client.`);
    await waitFor('stage.changed');
    await waitFor('ticket.closed');
  });

  it('the ticket goes to the Sales Lead when nobody holds the profile', async () => {
    await inQc();
    await prisma.profileHold.updateMany({ where: { profileId: profile, endedAt: null }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER' } });
    const res = await pass(manager);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.ownerId).toBe(lina.id);
    expect(await noticeOf(lina.id, 'REQUEST_DELIVERY')).not.toBeNull();
  });

  it('refused with an item unticked, for a member, the assignee, another team Lead, Sales and a Viewer', async () => {
    await inQc();
    const unticked = await pass(imran, { ...ALL, messageClear: false });
    expect(unticked.status).toBe(422);
    expect(unticked.body.message).toBe('Tick every item, or send it back.');
    expect((await pass(imran, {})).status).toBe(422);
    for (const u of [rakib, sumi, otherHead, lina, nadia, viewer]) expect((await pass(u)).status).toBe(403);
    expect(await stage()).toBe('QC');
    expect(await openOf('REQUEST_DELIVERY')).toHaveLength(0);
  });

  it('the Lead cannot pass an order assigned to themselves', async () => {
    await prisma.order.update({ where: { id: order }, data: { assigneeId: imran.id, opsStage: 'QC' } });
    const res = await pass(imran);
    expect(res.status).toBe(403);
    expect(await stage()).toBe('QC');
  });

  it('a pass on an order not in QC is refused; Super Admin may pass', async () => {
    expect((await pass(imran)).status).toBe(409);
    await inQc();
    expect((await pass(admin)).status).toBe(200);
  });
});

describe('T-296 · Send back', () => {
  it('needs notes; then QC failed, QC_SENT_BACK with the notes, audit, notice to the assignee', async () => {
    await inQc();
    const empty = await sendBack(imran, '   ');
    expect(empty.status).toBe(422);
    expect(empty.body.message).toBe('Write what needs fixing.');
    expect((await sendBack(imran)).status).toBe(422);
    expect((await sendBack(rakib, 'x')).status).toBe(403);

    const res = await sendBack(imran, 'Logo colours do not match the sheet');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('Sent back to Rakib.');
    expect(await stage()).toBe('QC_FAILED');
    expect((await lastEvent('QC_SENT_BACK')).meta).toMatchObject({ notes: 'Logo colours do not match the sheet', toUserId: rakib.id, line: 'Sent back by Imran' });
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: order, action: 'QC_SEND_BACK' } })).toBe(1);
    expect(await openOf('QC_WAITING')).toHaveLength(0);
    const n = await noticeOf(rakib.id, 'QC_SENT_BACK');
    expect((n?.payload as { text: string }).text).toBe(`Imran sent Harbor ${tag} back: Logo colours do not match the sheet`);
    await waitFor('stage.changed');
  });
});

describe('T-296 · Request delivery closes', () => {
  const passed = async () => {
    await inQc();
    expect((await pass(imran)).status).toBe(200);
    const [t] = await openOf('REQUEST_DELIVERY');
    return t;
  };

  it('stays open when the holder replies (ADR 0070 §4: Request delivery waits for the proof)', async () => {
    const t = await passed();
    const r = await post(nadia, { kind: 'WORK_UPDATE', body: 'Delivered it on Fiverr just now' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('OPEN');
  });

  it('when the holder presses Resolve', async () => {
    const t = await passed();
    expect((await resolve(nadia, t.id)).status).toBe(200);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).closedById).toBe(nadia.id);
  });

  it('when KAM sets the order to Delivered (Portal Bot)', async () => {
    const t = await passed();
    const later = afterCommit();
    await prisma.$transaction(async (tx) => {
      // As work.orderSync.ts does after it sets Done from KAM.
      for (const p of await closeOrderTickets(tx, order, ['REQUEST_DELIVERY', 'QC_WAITING'], null, new Date())) later.add({ publish: p });
    });
    await later.send();
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row).toMatchObject({ status: 'CLOSED', closedById: null });
    expect(((await lastEvent('TICKET_CLOSED')).meta as { line: string }).line).toMatch(/^Ticket closed by Portal Bot · /);
  });
});

describe('T-295 follow-ups', () => {
  it('the first Daily log moves To do to In progress and sends stage.changed', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO' } });
    const r = await post(rakib, { kind: 'DAILY_LOG', body: 'Started the layout', progress: 10 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await stage()).toBe('IN_PROGRESS');
    expect((await lastEvent('STAGE_CHANGED')).meta).toMatchObject({ from: 'TODO', to: 'IN_PROGRESS', auto: true });
    await waitFor('stage.changed');
  });

  it('a rolled-back stage change sends nothing', async () => {
    const later = afterCommit();
    await expect(
      prisma.$transaction(async (tx) => {
        later.add(await setOpsStage(tx, { orderId: order, to: 'QC', actorId: null }));
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    await new Promise((r) => setTimeout(r, 100));
    expect(events('stage.changed')).toHaveLength(0);
    expect(await stage()).toBe('IN_PROGRESS');
  });
});

describe('T-297 · the away backup stands in', () => {
  const backup = (from: Date, to: Date) =>
    prisma.leadBackup.create({ data: { teamId: crafters, leadId: imran.id, backupUserId: sumi.id, awayFrom: new Date(`${iso(from)}T00:00:00.000Z`), awayTo: new Date(`${iso(to)}T00:00:00.000Z`), createdById: imran.id } });

  it('inside the dates the backup assigns, moves a card and passes QC', async () => {
    await backup(new Date(today().getTime() - DAY), new Date(today().getTime() + DAY));
    await prisma.order.update({ where: { id: order }, data: { assigneeId: null, opsStage: 'TODO' } });
    const a = await assign(sumi, rakib.id);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const m = await move(sumi, 'IN_PROGRESS');
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    await inQc();
    // QC waiting goes to the backup while the Lead is away.
    expect(await noticeOf(sumi.id, 'QC_WAITING')).not.toBeNull();
    const p = await pass(sumi);
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(await stage()).toBe('DELIVERY_REQUESTED');
  });

  it('outside the dates the backup is a member again', async () => {
    await backup(new Date(today().getTime() + DAY), new Date(today().getTime() + 3 * DAY));
    await prisma.order.update({ where: { id: order }, data: { assigneeId: null, opsStage: 'TODO' } });
    expect((await assign(sumi, rakib.id)).status).toBe(403);
    expect((await move(sumi, 'IN_PROGRESS')).status).toBe(403);
    await prisma.order.update({ where: { id: order }, data: { assigneeId: rakib.id, opsStage: 'QC' } });
    expect((await pass(sumi)).status).toBe(403);
    expect(await stage()).toBe('QC');
  });
});

describe('T-296 · QC list', () => {
  it('the Lead sees the orders in QC; a member may not read it', async () => {
    await inQc();
    const res = await request(app).get('/api/v1/work/qc').set(auth(imran.id));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = (res.body.data.orders as { orderId: string; ticketId: string | null }[]).find((o) => o.orderId === order);
    expect(row?.ticketId).toBeTruthy();
    expect(res.body.data.checklist.map((c: { label: string }) => c.label)).toEqual(['Matches what the client asked for', 'Links and files open and work', 'Checked on mobile and desktop', 'Message is clear and easy to understand']);
    expect((await request(app).get('/api/v1/work/qc').set(auth(rakib.id))).status).toBe(403);
  });
});
