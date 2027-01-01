import { randomInt, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0147: the older Work screens (board, QC list, Needs attention, Ops desk, My tasks, My projects, assign list, team
// dashboard, Super Admin dashboard, Sales Lead desk) list and count only orders synced from the tab marked Current, or
// made in the portal. Every order sits in its own thread with no tab, so only the order rule decides. Real database;
// assertions look only at this file's rows.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', () => ({ queueFanout: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const num = (name: string) => `CS-${tag}-${name}`;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: num(name), fullName: `${name} ${tag}`, email: `cs-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, manager: U, lead: U, member: U, salesLead: U;
let team = '';
let profileId = '';
let dec = '';
let jan = '';
let realCurrent: string | null = null;
const units: string[] = [];
const projects: Record<string, string> = {};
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

type Stage = 'TODO' | 'IN_PROGRESS' | 'QC' | 'DELIVERED';
const order = async (name: string, sourceId: string, stage: Stage, o: { assigned?: boolean; deadlineAt: Date }) => {
  const projectId = (
    await prisma.project.create({
      data: {
        orderNumber: num(name), rowHash: 'h', profileName: `cs_${tag}`, profileId, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: team, status: 'WIP', lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = projectId;
  orders[name] = (
    await prisma.order.create({
      data: {
        projectId, orderKey: num(name), orderNumber: num(name), sourceId, kamStatus: stage === 'DELIVERED' ? 'DELIVERED' : 'WIP', deliveredByTeamId: team,
        assigneeId: o.assigned ? member.id : null, assignedAt: o.assigned ? new Date(Date.now() - DAY) : null, opsStage: stage, priority: 'MEDIUM',
        deadlineAt: o.deadlineAt, lastLogAt: new Date(), createdAt: new Date(Date.now() - 5 * HOUR),
      },
      select: { id: true },
    })
  ).id;
  await prisma.project.update({ where: { id: projectId }, data: { currentOrderId: orders[name] } });
  if (stage === 'DELIVERED')
    await prisma.workEvent.create({ data: { projectId, orderId: orders[name], type: 'STAGE_CHANGED', meta: { side: 'OPERATION', from: 'QC', to: 'DELIVERED' }, createdAt: new Date() } });
};

beforeAll(async () => {
  [admin, manager, lead, member, salesLead] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Manager'), mk('Lead'), mk('Member'), mk('Saleslead')]);
  const line = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  team = await unit('Ops team', 'TEAM', line);
  const salesTeam = await unit('Sales team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: line, position: 'HEAD' },
      { userId: lead.id, unitId: team, position: 'HEAD' },
      { userId: member.id, unitId: team },
      { userId: salesLead.id, unitId: salesTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `cs_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  const year = 1000 + randomInt(0, 800);
  dec = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(year, 11, 1)), spreadsheetId: `cs-${tag}`, tabName: `CS December ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  // One tab may be Current: this file borrows the flag and gives it back in afterAll.
  realCurrent = (await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } }))?.id ?? null;
  if (realCurrent) await prisma.sheetSource.update({ where: { id: realCurrent }, data: { isCurrent: false } });
  jan = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(year + 1, 0, 1)), spreadsheetId: `cs-${tag}`, tabName: `CS January ${tag}`, isCurrent: true, createdById: admin.id }, select: { id: true } })).id;
  const now = Date.now();
  for (const [m, src] of [['dec', dec], ['jan', jan]] as const) {
    await order(`${m}Qc`, src, 'QC', { assigned: true, deadlineAt: new Date(now + 5 * DAY) });
    await order(`${m}Free`, src, 'TODO', { deadlineAt: new Date(now + 6 * DAY) });
    await order(`${m}Mine`, src, 'IN_PROGRESS', { assigned: true, deadlineAt: new Date(now - DAY) });
    await order(`${m}Done`, src, 'DELIVERED', { assigned: true, deadlineAt: new Date(now + DAY) });
  }
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = [admin, manager, lead, member, salesLead].filter(Boolean).map((u) => u.id);
  if (ids.length) {
    await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
    await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.project.deleteMany({ where: { id: { in: ids } } });
  }
  if (profileId) await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: [dec, jan].filter(Boolean) } } });
  if (realCurrent) await prisma.sheetSource.update({ where: { id: realCurrent }, data: { isCurrent: true } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
});

const get = async (as: U, path: string, query: Record<string, string> = {}) => {
  const res = await request(app).get(`/api/v1/work${path}`).query(query).set(auth(as.id));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
/** This file's order names among the given ids, sorted. */
const named = (ids: (string | null | undefined)[]) => Object.keys(orders).filter((k) => ids.includes(orders[k])).sort();

describe('ADR 0147: the Work screens show only the current KAM tab', () => {
  it('board', async () => {
    const data = await get(lead, '/board');
    const ids = (data.columns as { cards: { orderId: string }[] }[]).flatMap((c) => c.cards.map((x) => x.orderId));
    expect(named(ids)).toEqual(['janFree', 'janMine', 'janQc']);
  });

  it('QC list', async () => {
    const data = await get(lead, '/qc');
    expect(named((data.orders as { orderId: string }[]).map((o) => o.orderId))).toEqual(['janQc']);
  });

  it('needs attention', async () => {
    const data = await get(lead, '/needs-attention');
    const ids = (data.orders as { orderId: string }[]).map((o) => o.orderId);
    expect(named(ids)).toContain('janMine');
    expect(named(ids).filter((n) => n.startsWith('dec'))).toEqual([]);
  });

  it('Ops desk: new orders, QC count and member load', async () => {
    const data = await get(lead, '/ops-desk');
    expect(named((data.newOrders as { orderId: string }[]).map((o) => o.orderId))).toEqual(['janFree']);
    expect(data.counts.qcWaiting).toBe(1);
    const row = (data.members as { members: { id: string; activeOrders: number }[] }[]).flatMap((t) => t.members).find((m) => m.id === member.id);
    expect(row?.activeOrders).toBe(2);
  });

  it('My tasks', async () => {
    const data = await get(member, '/my-tasks');
    expect(named((data.tasks as { orderId: string | null }[]).map((t) => t.orderId))).toEqual(['janMine', 'janQc']);
  });

  it('My projects: running and delivered', async () => {
    const data = await get(lead, '/my-projects');
    expect(named((data.running as { orderId: string }[]).map((r) => r.orderId))).toEqual(['janFree', 'janMine', 'janQc']);
    expect(named((data.delivered as { orderId: string }[]).map((r) => r.orderId))).toEqual(['janDone']);
  });

  it('assign list: active orders per member', async () => {
    const data = await get(lead, `/orders/${orders.janFree}/assign-list`);
    expect((data.members as { id: string; activeOrders: number }[]).find((m) => m.id === member.id)?.activeOrders).toBe(2);
  });

  it('team dashboard: unassigned, QC waiting and deliveries ("Who has the work")', async () => {
    const data = await get(manager, '/dashboard');
    expect((data.teams as { teamId: string; unassigned: number }[]).find((t) => t.teamId === team)?.unassigned).toBe(1);
    const row = (data.oversight.teams as { teamId: string; qcWaiting: number; week: { delivered: number } }[]).find((t) => t.teamId === team);
    expect(row?.qcWaiting).toBe(1);
    expect(row?.week.delivered).toBe(1);
  });

  it('Super Admin dashboard: QC waiting', async () => {
    const data = await get(admin, '/admin-dashboard');
    expect((data.operation as { teamId: string; qcWaiting: number }[]).find((t) => t.teamId === team)?.qcWaiting).toBe(1);
  });

  it('Sales Lead desk: late orders and delivered today', async () => {
    const data = await get(salesLead, '/sales-lead-desk');
    expect(named((data.lateOrders as { id: string }[]).map((o) => o.id))).toEqual(['janMine']);
    expect(named((data.deliveredToday as { id: string }[]).map((o) => o.id))).toEqual(['janDone']);
  });

  it('switching the Current tab moves the lists', async () => {
    await prisma.sheetSource.update({ where: { id: jan }, data: { isCurrent: false } });
    await prisma.sheetSource.update({ where: { id: dec }, data: { isCurrent: true } });
    try {
      const data = await get(lead, '/board');
      const ids = (data.columns as { cards: { orderId: string }[] }[]).flatMap((c) => c.cards.map((x) => x.orderId));
      expect(named(ids)).toEqual(['decFree', 'decMine', 'decQc']);
    } finally {
      await prisma.sheetSource.update({ where: { id: dec }, data: { isCurrent: false } });
      await prisma.sheetSource.update({ where: { id: jan }, data: { isCurrent: true } });
    }
  });
});
