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
let dec = '';
let jan = '';
let realCurrent: string | null = null;
const orders: Record<string, string> = {};

const order = async (name: string, kamStatus: 'WIP' | 'DELIVERED', sourceId: string | null) => {
  orders[name] = (
    await prisma.order.create({ data: { projectId, orderKey: num(name), orderNumber: num(name), kamStatus, sourceId, deadlineAt: new Date('2001-01-01') }, select: { id: true } })
  ).id;
};

const listed = async () => {
  const res = await request(app).get('/api/v1/flow/orders').query({ q: `CT-${tag}`, tab: 'all', limit: 30 }).set(auth(adminId));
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
  // The thread itself has no tab, so only the order rule decides.
  projectId = (
    await prisma.project.create({ data: { orderNumber: num('thread'), rowHash: 'h', profileName: `ct_${tag}`, clientUserId: `Client ${tag}`, name: `Client ${tag}`, status: 'WIP', lastSyncedAt: new Date() }, select: { id: true } })
  ).id;
  await order('decDelivered', 'DELIVERED', dec);
  await order('decOpen', 'WIP', dec);
  await order('janDelivered', 'DELIVERED', jan);
  await order('janOpen', 'WIP', jan);
  await order('portal', 'WIP', null);
});

afterAll(async () => {
  if (projectId) {
    await prisma.order.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
  }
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
