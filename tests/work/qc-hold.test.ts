import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-338 / ADR 0072: an Ops member's Draft or Delivery is held for QC. Sales never sees a held message (thread, history,
// changes, log, orders, lists, tickets, counts, notices, realtime, files); the turn waits for QC pass. QC pass shows it
// with "QC passed" and moves the turn; QC fail sends the note to the member only. Leads post directly. Daily log flag.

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
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => ({ size: 1000, contentType: 'image/png' }),
  copyObject: async () => undefined,
  putObject: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { features, FEATURE_OFF } from '../../src/config/features';
import { buildKey } from '../../src/modules/File/file.service';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `QH-${tag}-${name}`, fullName: name, email: `qh-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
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
  const profileName = `qh_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `qh ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `QH-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `QH-${tag}-1`, orderNumber: `QH-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `QH-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  const backupIds = (await prisma.leadBackup.findMany({ where: { teamId: crafters }, select: { id: true } })).map((r) => r.id);
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ticketIds, ...backupIds, order] } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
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
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: [lina.id, nadia.id, imran.id, rakib.id, sumi.id] } } });
  features.dailyLog = true;
  sent.length = 0;
});

const ALL = { matchesRequest: true, linksWork: true, checkedDevices: true, messageClear: true };
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, body: object) => request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send(body);
const draft = (as: U, body = `Draft ${randomUUID()}`, updateType: 'DRAFT' | 'DELIVERY' = 'DRAFT') => post(as, { kind: 'WORK_UPDATE', body, updateType, orderId: order });
const pass = (as: U) => request(app).post(`/api/v1/work/orders/${order}/qc-pass`).set(auth(as.id)).send({ checklist: ALL });
const sendBack = (as: U, notes: string) => request(app).post(`/api/v1/work/orders/${order}/send-back`).set(auth(as.id)).send({ notes });
const stage = async () => (await prisma.order.findUniqueOrThrow({ where: { id: order } })).opsStage;
const turn = () => prisma.threadTurn.findUnique({ where: { projectId: harbor } });
const noticesOf = (userIds: string[], type?: string) => prisma.notification.findMany({ where: { recipientId: { in: userIds }, ...(type ? { type } : {}) } });
const reachedAny = (userIds: string[]) => sent.filter((s) => userIds.some((u) => JSON.stringify(s.ids).includes(u)));
const settle = () => new Promise((r) => setTimeout(r, 300));

/** A member's held Delivery (ADR 0102: a Draft is no longer held); returns the item id and its text. */
const heldDraft = async (updateType: 'DRAFT' | 'DELIVERY' = 'DELIVERY') => {
  const text = `Secret ${updateType} ${randomUUID()}`;
  const res = await draft(rakib, text, updateType);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.data.held).toBe(true);
  expect(res.body.message).toBe('Sent to your Lead for QC. Sales sees it after QC pass.');
  return { id: res.body.data.itemId as string, text };
};

describe('T-338 / ADR 0102 · only a member Delivery is held for QC', () => {
  it('a member Draft goes straight to Sales: not held, no QC, the turn moves', async () => {
    const text = `Member draft ${randomUUID()}`;
    const res = await draft(rakib, text, 'DRAFT');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.held).toBe(false);
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId } })).toMatchObject({ qcState: null, status: 'NEW', updateType: 'DRAFT' });
    expect(await stage()).toBe('IN_PROGRESS');
    expect(await prisma.ticket.count({ where: { orderId: order, type: 'QC_WAITING', status: 'OPEN' } })).toBe(0);
    expect((await turn())?.side).toBe('SALES');
    expect(JSON.stringify((await get(lina, `/work/projects/${harbor}`)).body)).toContain(text);
  });

  it('a member Draft still posts while a Delivery waits in QC', async () => {
    await heldDraft();
    const res = await draft(rakib, `Another draft ${randomUUID()}`, 'DRAFT');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.held).toBe(false);
    expect(await stage()).toBe('QC');
  });

  it('holds it: no status, order in QC, QC waiting for the Lead, grey line, no turn move', async () => {
    const { id } = await heldDraft();
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ qcState: 'PENDING', status: null, updateType: 'DELIVERY', orderId: order });
    expect(await stage()).toBe('QC');
    expect(await prisma.ticket.count({ where: { orderId: order, type: 'QC_WAITING', status: 'OPEN' } })).toBe(1);
    const line = await prisma.workEvent.findFirstOrThrow({ where: { projectId: harbor, type: 'STAGE_CHANGED' }, orderBy: { id: 'desc' } });
    expect(line.itemId).toBeNull();
    expect(line.meta).toMatchObject({ to: 'QC', line: 'Submitted for QC by Rakib' });
    expect(await noticesOf([imran.id], 'QC_WAITING')).toHaveLength(1);
    expect((await turn())?.side ?? null).not.toBe('SALES');
  });

  it('refuses a second held message while the order is in QC', async () => {
    await heldDraft();
    expect((await draft(rakib, undefined, 'DELIVERY')).status).toBe(409);
  });

  it('the Ops member sees the held message with its state', async () => {
    const { id } = await heldDraft();
    const res = await get(rakib, `/work/projects/${harbor}`);
    expect(res.status).toBe(200);
    expect(res.body.data.items.find((i: { id: string }) => i.id === id)).toMatchObject({ qcState: 'PENDING' });
  });
});

describe('T-338 · security: a held message never reaches Sales', () => {
  const salesIds = () => [lina.id, nadia.id];

  it('sends Sales no notice and no realtime event about the message', async () => {
    const { id, text } = await heldDraft();
    await settle();
    expect(await noticesOf(salesIds())).toHaveLength(0);
    // T-339: not even the QC waiting ticket's ids-only refresh reaches Sales.
    const toSales = reachedAny(salesIds()).map((s) => s.event);
    expect(JSON.stringify(toSales)).not.toContain(id);
    expect(JSON.stringify(toSales)).not.toContain(text);
    expect(toSales).toEqual([]);
  });

  for (const who of ['lina', 'nadia', 'viewer'] as const) {
    it(`leaves it out of the thread, history, changes and log for ${who}`, async () => {
      const reader = { lina, nadia, viewer }[who];
      const { id, text } = await heldDraft();
      for (const path of [`/work/projects/${harbor}`, `/work/projects/${harbor}/history?orderId=${order}`, `/work/projects/${harbor}/changes?sinceEventId=0`, `/work/projects/${harbor}/log`]) {
        const res = await get(reader, path);
        expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
        const body = JSON.stringify(res.body);
        expect(body, path).not.toContain(id);
        expect(body, path).not.toContain(text);
      }
      // The grey line is there for Sales.
      const open = await get(reader, `/work/projects/${harbor}`);
      expect(JSON.stringify(open.body.data.events)).toContain('Submitted for QC by Rakib');
      expect((await get(reader, `/work/projects/${harbor}/history?around=${id}`)).status).toBe(404);
    });
  }

  it('leaves it out of lists, counts, tickets and order counts for Sales', async () => {
    const { id, text } = await heldDraft();
    for (const path of ['/work/open-projects', '/work/projects?tab=WIP', '/work/queue', '/work/my-tickets', '/work/my-tickets?filter=PROJECTS', `/work/projects/${harbor}/orders`, '/work/counts', `/work/search?q=${encodeURIComponent(text)}`]) {
      const res = await get(lina, path);
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
      const body = JSON.stringify(res.body);
      expect(body, path).not.toContain(id);
      expect(body, path).not.toContain(text);
    }
    const queue = await get(lina, '/work/queue');
    expect(JSON.stringify(queue.body.data)).not.toContain(harbor);
    const own = JSON.stringify((await get(rakib, `/work/projects/${harbor}/orders`)).body.data);
    const sales = JSON.stringify((await get(lina, `/work/projects/${harbor}/orders`)).body.data);
    expect(own).not.toBe(sales); // the member's order counts the held message, Sales' does not
  });

  it('refuses its files to Sales and serves them to the member', async () => {
    const { id } = await heldDraft();
    const key = buildKey('WORK_ATTACHMENT', rakib.id, 'held.png');
    await prisma.workItemAttachment.create({ data: { itemId: id, key, name: 'held.png', contentType: 'image/png', size: 10 } });
    const download = (as: U) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));
    expect((await download(lina)).status).toBe(404);
    expect((await download(nadia)).status).toBe(404);
    expect((await download(imran)).status).toBe(200);
  });
});

describe('T-338 · QC pass and QC fail on the held message', () => {
  it('a Draft held before ADR 0102 can still be passed: it shows to Sales and the order goes back to In progress', async () => {
    const old = await prisma.workItem.create({
      data: { projectId: harbor, orderId: order, kind: 'WORK_UPDATE', updateType: 'DRAFT', fromSide: 'OPERATION', body: `Old held draft ${randomUUID()}`, qcState: 'PENDING', createdById: rakib.id },
      select: { id: true },
    });
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'QC' } });
    const res = await pass(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.stage).toBe('IN_PROGRESS');
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ qcState: 'PASSED', status: 'NEW', qcById: imran.id });
  });

  it('QC pass needs all four checks', async () => {
    await heldDraft();
    const res = await request(app).post(`/api/v1/work/orders/${order}/qc-pass`).set(auth(imran.id)).send({ checklist: { ...ALL, checkedDevices: false } });
    expect(res.status).toBe(422);
    expect(await stage()).toBe('QC');
  });

  it('QC pass shows a Delivery to Sales with QC passed, moves the turn and tells Sales', async () => {
    const { id, text } = await heldDraft();
    const res = await pass(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.stage).toBe('DELIVERY_REQUESTED');
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ qcState: 'PASSED', status: 'NEW', qcById: imran.id });
    expect(await turn()).toMatchObject({ side: 'SALES', latestItemId: id });
    const seen = await get(lina, `/work/projects/${harbor}`);
    expect(seen.body.data.items.find((i: { id: string }) => i.id === id)).toMatchObject({ body: text, qcState: 'PASSED' });
    expect(JSON.stringify(seen.body.data.events)).toContain('QC passed by Imran');
    await settle();
    expect((await noticesOf([lina.id, nadia.id], 'WORK_ITEM_NEW')).length).toBeGreaterThan(0);
  });

  it('QC pass on a Delivery moves the order to Delivery requested', async () => {
    await heldDraft('DELIVERY');
    const res = await pass(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stage()).toBe('DELIVERY_REQUESTED');
    expect(await prisma.ticket.count({ where: { orderId: order, type: 'REQUEST_DELIVERY', status: 'OPEN' } })).toBe(1);
  });

  it('QC fail sends the note to the member only; Sales never sees the message or the note', async () => {
    const { id, text } = await heldDraft();
    const note = `Fix the header ${randomUUID()}`;
    const res = await sendBack(imran, note);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stage()).toBe('QC_FAILED');
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ qcState: 'FAILED', qcNote: note, status: null });
    const own = await get(rakib, `/work/projects/${harbor}`);
    expect(own.body.data.items.find((i: { id: string }) => i.id === id)).toMatchObject({ qcState: 'FAILED', qcNote: note });
    expect(await noticesOf([rakib.id], 'QC_SENT_BACK')).toHaveLength(1);
    for (const path of [`/work/projects/${harbor}`, `/work/projects/${harbor}/changes?sinceEventId=0`, `/work/projects/${harbor}/log`]) {
      const body = JSON.stringify((await get(lina, path)).body);
      expect(body, path).not.toContain(id);
      expect(body, path).not.toContain(text);
      expect(body, path).not.toContain(note);
    }
    await settle();
    expect(await noticesOf([lina.id, nadia.id])).toHaveLength(0);
    expect((await turn())?.side ?? null).not.toBe('SALES');
  });

  it('a member cannot pass their own held message', async () => {
    await heldDraft();
    expect((await pass(rakib)).status).toBe(403);
  });
});

describe('ADR 0102 · the QC list carries the held message and the last results', () => {
  const list = (as: U) => get(as, '/work/qc');
  type Row = { orderId: string; message: string | null; updateType: string | null; sentBy: string | null; sentAt: string | null; files: { key: string; name: string; contentType: string; size: number }[] };
  type Checked = { orderId: string; projectId: string; client: string; orderNumber: string; message: string | null; result: string; by: string; at: string };

  it('gives the Lead the message, its sender and files, then the result; never another team or Sales', async () => {
    const { id, text } = await heldDraft();
    const key = buildKey('WORK_ATTACHMENT', rakib.id, 'final.png');
    await prisma.workItemAttachment.create({ data: { itemId: id, key, name: 'final.png', contentType: 'image/png', size: 10 } });
    const res = await list(imran);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = (res.body.data.orders as Row[]).find((o) => o.orderId === order);
    expect(row).toMatchObject({ message: text, updateType: 'DELIVERY', sentBy: 'Rakib', files: [{ key, name: 'final.png', contentType: 'image/png', size: 10 }] });
    expect(row?.sentAt).toBeTruthy();
    expect((res.body.data.checked as Checked[]).some((c) => c.orderId === order)).toBe(false);

    // Sales, a Viewer and a member get no list; another team's Lead gets a list without this order or its text.
    for (const who of [lina, nadia, viewer, rakib]) expect((await list(who)).status).toBe(403);
    const other = await list(otherHead);
    expect(other.status).toBe(200);
    expect(JSON.stringify(other.body)).not.toContain(text);
    expect(JSON.stringify(other.body)).not.toContain(order);

    expect((await pass(imran)).status).toBe(200);
    const after = await list(imran);
    expect((after.body.data.orders as Row[]).some((o) => o.orderId === order)).toBe(false);
    const checked = after.body.data.checked as Checked[];
    expect(checked.length).toBeLessThanOrEqual(10);
    expect(checked[0]).toMatchObject({ orderId: order, projectId: harbor, client: `Harbor ${tag}`, orderNumber: `QH-${tag}-1`, message: text, result: 'APPROVED', by: 'Imran' });
    expect(JSON.stringify((await list(otherHead)).body)).not.toContain(text);
  });

  it('gives the Lead the order files the project type asks for', async () => {
    await heldDraft();
    const file = await prisma.orderFile.create({ data: { orderId: order, label: 'Report', url: 'https://example.com/report', addedById: rakib.id } });
    try {
      const row = ((await list(imran)).body.data.orders as (Row & { orderFiles: unknown })[]).find((o) => o.orderId === order);
      expect(row?.orderFiles).toEqual([{ label: 'Report', url: 'https://example.com/report', key: null, name: null }]);
    } finally {
      await prisma.orderFile.delete({ where: { id: file.id } });
    }
  });

  it('an order in QC with no held message has no message and no files; a send-back shows as SENT_BACK', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'QC' } });
    const row = ((await list(imran)).body.data.orders as Row[]).find((o) => o.orderId === order);
    expect(row).toMatchObject({ message: null, updateType: null, sentBy: null, sentAt: null, files: [] });
    expect((await sendBack(imran, 'Fix the footer links')).status).toBe(200);
    expect(((await list(imran)).body.data.checked as Checked[])[0]).toMatchObject({ orderId: order, message: null, result: 'SENT_BACK', by: 'Imran' });
  });
});

describe('T-338 · no QC above member', () => {
  for (const who of ['imran', 'manager'] as const) {
    it(`${who} posts a Draft straight to Sales`, async () => {
      const as = { imran, manager }[who];
      const text = `Direct ${who} ${randomUUID()}`;
      const res = await draft(as, text);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.held).toBe(false);
      expect(await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId } })).toMatchObject({ qcState: null, status: 'NEW' });
      expect(await stage()).toBe('IN_PROGRESS');
      expect((await turn())?.side).toBe('SALES');
      expect(JSON.stringify((await get(lina, `/work/projects/${harbor}`)).body)).toContain(text);
    });
  }
});

describe('T-338 · Daily log flag', () => {
  const log = (as: U) => post(as, { kind: 'DAILY_LOG', body: 'Worked on the header today', progress: 30, orderId: order });

  it('off: the server refuses a Daily log with 403 FEATURE_OFF', async () => {
    features.dailyLog = false;
    const res = await log(rakib);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain(FEATURE_OFF);
    expect((await get(rakib, '/auth/me/access')).body.data.features.dailyLog).toBe(false);
  });

  it('on: a Daily log posts and moves To do to In progress', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO' } });
    const res = await log(rakib);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stage()).toBe('IN_PROGRESS');
    expect((await get(rakib, '/auth/me/access')).body.data.features.dailyLog).toBe(true);
  });

  it('off: a member post moves To do to In progress once the checklist is confirmed (ADR 0102 §26)', async () => {
    features.dailyLog = false;
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO', assigneeId: rakib.id, checklistConfirmedAt: new Date() } });
    const res = await post(rakib, { kind: 'WORK_UPDATE', body: 'Started on the layout', orderId: order });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stage()).toBe('IN_PROGRESS');
  });

  it('on: a plain message leaves To do alone', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO' } });
    expect((await post(rakib, { kind: 'WORK_UPDATE', body: 'Started on the layout', orderId: order })).status).toBe(200);
    expect(await stage()).toBe('TODO');
  });

  it('Start work moves To do to In progress once, for Operation only', async () => {
    features.dailyLog = false;
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO' } });
    const start = (as: U) => request(app).post(`/api/v1/work/orders/${order}/start`).set(auth(as.id)).send({});
    expect((await start(lina)).status).toBe(403);
    expect((await start(sumi)).status).not.toBe(200);
    const res = await start(rakib);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stage()).toBe('IN_PROGRESS');
    expect((await start(rakib)).status).toBe(409);
  });
});
