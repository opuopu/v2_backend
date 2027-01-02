import { randomInt, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0147: every list and count shows only orders synced from the tab marked Current (or made in the portal). An order
// last synced from an older tab is not counted, even when its thread also has orders of the current tab. Switching the
// Current tab moves every count at once. Real database; assertions look only at this file's rows.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', () => ({ queueFanout: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const num = (name: string) => `CT-${tag}-${name}`;

let adminId = '';
let projectId = '';
let profileId = '';
let decOnly = '';
let dec = '';
let jan = '';
let realCurrent: string | null = null;
const orders: Record<string, string> = {};

const order = async (name: string, kamStatus: 'WIP' | 'DELIVERED', sourceId: string | null) => {
  orders[name] = (
    await prisma.order.create({ data: { projectId, orderKey: num(name), orderNumber: num(name), kamStatus, sourceId, deadlineAt: new Date('2001-01-01') }, select: { id: true } })
  ).id;
};

// This file's rows by their profile; a search word would find every month (month filter, rule 7).
const listed = async (more: Record<string, string> = {}) => {
  const res = await request(app).get('/api/v1/flow/orders').query({ profileId, tab: 'all', limit: 30, ...more }).set(auth(adminId));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const ids = (res.body.data as { orderId: string }[]).map((r) => r.orderId);
  return { names: Object.keys(orders).filter((k) => ids.includes(orders[k])).sort(), delivered: res.body.meta.tabs.delivered as number };
};

beforeAll(async () => {
  adminId = (
    await prisma.user.create({
      data: { employeeId: `CT-${tag}-Admin`, fullName: `Admin ${tag}`, email: `ct-${tag}@example.test`, accountStatus: 'ACTIVE', systemRole: 'SUPER_ADMIN' },
      select: { id: true },
    })
  ).id;
  // Far ahead, so this file's December tab is the newest older tab and its rows lead the safety list.
  const year = 3000 + randomInt(0, 5000);
  dec = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(year, 11, 1)), spreadsheetId: `ct-${tag}`, tabName: `CT December ${tag}`, createdById: adminId }, select: { id: true } })).id;
  // One tab may be Current: this file borrows the flag and gives it back in afterAll.
  realCurrent = (await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } }))?.id ?? null;
  if (realCurrent) await prisma.sheetSource.update({ where: { id: realCurrent }, data: { isCurrent: false } });
  jan = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(year + 1, 0, 1)), spreadsheetId: `ct-${tag}`, tabName: `CT January ${tag}`, isCurrent: true, createdById: adminId }, select: { id: true } })).id;
  profileId = (await prisma.profile.create({ data: { name: `ct_${tag}` }, select: { id: true } })).id;
  // The thread itself has no tab, so only the order rule decides.
  projectId = (
    await prisma.project.create({ data: { orderNumber: num('thread'), rowHash: 'h', profileName: `ct_${tag}`, profileId, clientUserId: `Client ${tag}`, name: `Client ${tag}`, status: 'WIP', lastSyncedAt: new Date() }, select: { id: true } })
  ).id;
  // A client whose only thread is of December, still open, with no message yet.
  decOnly = (
    await prisma.project.create({ data: { orderNumber: num('deconly'), rowHash: 'h', profileName: `ct_${tag}`, profileId, clientUserId: `Decclient ${tag}`, name: `Decclient ${tag}`, status: 'WIP', sourceId: dec, lastSyncedAt: new Date() }, select: { id: true } })
  ).id;
  await order('decDelivered', 'DELIVERED', dec);
  await order('decOpen', 'WIP', dec);
  await order('janDelivered', 'DELIVERED', jan);
  await order('janOpen', 'WIP', jan);
  await order('portal', 'WIP', null);
  await prisma.order.create({ data: { projectId, orderKey: num('decCancelled'), orderNumber: num('decCancelled'), kamStatus: 'CANCELLED', sourceId: dec, deadlineAt: new Date('2001-01-01') } });
});

afterAll(async () => {
  for (const id of [projectId, decOnly].filter(Boolean)) {
    await prisma.workItem.deleteMany({ where: { projectId: id } });
    await prisma.order.deleteMany({ where: { projectId: id } });
    await prisma.project.deleteMany({ where: { id } });
  }
  if (profileId) await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: [dec, jan].filter(Boolean) } } });
  if (realCurrent) await prisma.sheetSource.update({ where: { id: realCurrent }, data: { isCurrent: true } });
  if (adminId) await prisma.user.deleteMany({ where: { id: adminId } });
});

describe('ADR 0147: only the current KAM tab', () => {
  it('a December delivery is not counted in January; a January delivery is', async () => {
    const { names, delivered } = await listed();
    expect(names).toEqual(['janDelivered', 'janOpen', 'portal']);
    expect(delivered).toBe(1);
  });

  it('switching the Current tab moves every count', async () => {
    await prisma.sheetSource.update({ where: { id: jan }, data: { isCurrent: false } });
    await prisma.sheetSource.update({ where: { id: dec }, data: { isCurrent: true } });
    try {
      const { names, delivered } = await listed();
      expect(names).toEqual(['decDelivered', 'decOpen', 'portal']);
      expect(delivered).toBe(1);
    } finally {
      await prisma.sheetSource.update({ where: { id: dec }, data: { isCurrent: false } });
      await prisma.sheetSource.update({ where: { id: jan }, data: { isCurrent: true } });
    }
  });

  it('the Super Admin sees an open order of an older tab in the safety list; nobody else gets the list', async () => {
    const res = await request(app).get('/api/v1/flow/overview').set(auth(adminId));
    expect(res.status).toBe(200);
    const list = res.body.data.notInTab as { total: number; rows: { orderId: string; client: string; orderNumber: string; lastMonth: string }[] };
    const mine = list.rows.filter((r) => Object.values(orders).includes(r.orderId));
    expect(mine.map((r) => r.orderId)).toEqual([orders.decOpen]);
    expect(mine[0]).toMatchObject({ client: `Client ${tag}`, orderNumber: num('decOpen') });
    expect(mine[0].lastMonth).toMatch(/^\d{4}-12$/);
    expect(list.total).toBeGreaterThanOrEqual(1);
    const viewer = (
      await prisma.user.create({ data: { employeeId: `CT-${tag}-Viewer`, fullName: `Viewer ${tag}`, email: `ct-${tag}-v@example.test`, accountStatus: 'ACTIVE', systemRole: 'VIEWER' }, select: { id: true } })
    ).id;
    try {
      const v = await request(app).get('/api/v1/flow/overview').set(auth(viewer));
      expect(v.status).toBe(200);
      expect(v.body.data.notInTab).toBeNull();
    } finally {
      await prisma.user.deleteMany({ where: { id: viewer } });
    }
  });

  it('an old order still opens by its direct link', async () => {
    const res = await request(app).get(`/api/v1/flow/projects/${projectId}`).query({ orderId: orders.decDelivered }).set(auth(adminId));
    expect(res.status).toBe(200);
  });
});

describe('Orders page month filter', () => {
  const monthOf = async (id: string) => (await prisma.sheetSource.findUniqueOrThrow({ where: { id }, select: { month: true } })).month.toISOString().slice(0, 7);

  it('the months are those of Settings › KAM sheet, newest first, the current one marked', async () => {
    const res = await request(app).get('/api/v1/flow/months').set(auth(adminId));
    expect(res.status).toBe(200);
    const months = res.body.data as { month: string; current: boolean }[];
    expect(months.slice(0, 2)).toEqual([
      { month: await monthOf(jan), current: true },
      { month: await monthOf(dec), current: false },
    ]);
    expect(months.filter((m) => m.current)).toHaveLength(1);
  });

  it('default and the current month: the current tab, as before', async () => {
    expect((await listed()).names).toEqual(['janDelivered', 'janOpen', 'portal']);
    expect((await listed({ month: await monthOf(jan) })).names).toEqual(['janDelivered', 'janOpen', 'portal']);
  });

  it('December shows only December orders that are not in January, with its own counts; Cancelled has its own tab and is in All', async () => {
    const month = await monthOf(dec);
    const { names, delivered } = await listed({ month });
    expect(names).toEqual(['decDelivered', 'decOpen']);
    expect(delivered).toBe(1);
    const all = await request(app).get('/api/v1/flow/orders').query({ profileId, tab: 'all', month }).set(auth(adminId));
    expect((all.body.data as { orderNumber: string }[]).map((r) => r.orderNumber).sort()).toEqual([num('decCancelled'), num('decDelivered'), num('decOpen')].sort());
    expect(all.body.meta.tabs).toMatchObject({ all: 3, cancelled: 1, delivered: 1, open: 1 });
    const cancelled = await request(app).get('/api/v1/flow/orders').query({ profileId, tab: 'cancelled', month }).set(auth(adminId));
    expect((cancelled.body.data as { orderNumber: string }[]).map((r) => r.orderNumber)).toEqual([num('decCancelled')]);
  });

  it('the current month keeps today\'s rule: no Cancelled tab, no cancelled order in All', async () => {
    const res = await request(app).get('/api/v1/flow/orders').query({ profileId, tab: 'all' }).set(auth(adminId));
    expect(res.body.meta.tabs.cancelled).toBeUndefined();
    expect((await request(app).get('/api/v1/flow/orders').query({ tab: 'cancelled' }).set(auth(adminId))).status).toBe(400);
  });

  it('a month that is not registered is refused', async () => {
    const res = await request(app).get('/api/v1/flow/orders').query({ month: '1999-01' }).set(auth(adminId));
    expect(res.status).toBe(400);
  });

  it('search finds an order of any month', async () => {
    const res = await request(app).get('/api/v1/flow/orders').query({ q: num('decDelivered'), tab: 'all' }).set(auth(adminId));
    expect((res.body.data as { orderId: string }[]).map((r) => r.orderId)).toEqual([orders.decDelivered]);
  });

  it('a December-only client is in Messages and its thread opens with its messages', async () => {
    const all = await request(app).get('/api/v1/work/messages').query({ tab: 'all', q: `Decclient ${tag}` }).set(auth(adminId));
    expect(all.status).toBe(200);
    expect((all.body.data as { projectId: string }[]).map((r) => r.projectId)).toEqual([decOnly]);
    await prisma.workItem.create({ data: { projectId: decOnly, kind: 'WORK_UPDATE', fromSide: 'SALES', body: 'Client asked for the final files', status: 'NEW', createdById: adminId } });
    const thread = await request(app).get(`/api/v1/work/projects/${decOnly}`).set(auth(adminId));
    expect(thread.status).toBe(200);
    expect((thread.body.data.items as { body: string }[]).map((i) => i.body)).toContain('Client asked for the final files');
  });
});
