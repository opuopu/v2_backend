import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-347 / ADR 0086: GET /work/my-projects carries the figures of the one dashboard design. Each row says whether it is
// at risk and whether its thread waits on Operation; a Lead and a Manager get one row per team member, where a project
// with several people counts for each of them, and every figure equals the rows of that person's list.
// Real database; assertions look only at this file's teams and orders.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `LM-${tag}-${name}`, fullName: `${name} ${tag}`, email: `lm-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let manager: U, lead: U, rina: U, tanim: U, idle: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
let team = '', sourceId = '';

const unit = async (name: string, type: 'DEPARTMENT' | 'SERVICE_LINE' | 'TEAM', parentId: string | null) => {
  if (type === 'DEPARTMENT') {
    const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
    if (found) return found.id;
  }
  const id = (
    await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId, ...(type === 'DEPARTMENT' ? { departmentKind: 'OPERATION' as const } : {}) }, select: { id: true } })
  ).id;
  units.push(id);
  return id;
};
type Stage = 'TODO' | 'IN_PROGRESS' | 'QC';
const project = async (name: string, o: { assigneeId?: string | null; opsStage?: Stage; deadlineAt: Date } | null, status: 'WIP' | 'MAINTENANCE' = 'WIP') => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `LM-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `lm_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: team, status, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  if (!o) return;
  const order = await prisma.order.create({
    data: {
      projectId: id, orderKey: `LM-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: team, assigneeId: o.assigneeId ?? null,
      assignedAt: o.assigneeId ? new Date(Date.now() - DAY) : null, opsStage: o.opsStage ?? 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: o.deadlineAt, lastLogAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
};

type Person = { id: string; name: string };
type Running = { projectId: string; late: boolean; atRisk: boolean; openTicket: boolean; stage: string; people: Person[] };
type Maint = { projectId: string; openTicket: boolean; assignees: Person[] };
type Member = { person: Person; teamId: string | null; activeOrders: number; maintenance: number; late: number; atRisk: number; qcWaiting: number };
type Reply = {
  role: string;
  counts: { running: number; late: number; maintenance: number; atRisk: number; qcWaiting: number };
  members: Member[];
  running: Running[];
  maintenance: Maint[];
};
const read = async (who: U, query = ''): Promise<Reply> => {
  const res = await request(app).get(`/api/v1/work/my-projects${query}`).set(auth(who.id));
  expect(res.status).toBe(200);
  return res.body.data as Reply;
};
const nameOf = (id: string) => Object.keys(projects).find((k) => projects[k] === id);
/** A person's figures, worked out from the rows the way the person filter shows them. */
const fromRows = (d: Reply, id: string) => {
  const run = d.running.filter((r) => r.people.some((p) => p.id === id));
  const maint = d.maintenance.filter((r) => r.assignees.some((p) => p.id === id));
  return {
    activeOrders: run.length,
    maintenance: maint.length,
    late: run.filter((r) => r.late).length,
    atRisk: run.filter((r) => r.atRisk).length,
    qcWaiting: run.filter((r) => r.stage === 'QC').length,
  };
};

beforeAll(async () => {
  [manager, lead, rina, tanim, idle, admin] = await Promise.all([mk('Manager'), mk('Lead'), mk('Rina'), mk('Tanim'), mk('Idle'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const line = await unit('LM line', 'SERVICE_LINE', await unit('Ops', 'DEPARTMENT', null));
  team = await unit('LM team', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: line, position: 'HEAD' },
      { userId: lead.id, unitId: team, position: 'HEAD' },
      { userId: rina.id, unitId: team },
      { userId: tanim.id, unitId: team },
      { userId: idle.id, unitId: team },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `lm ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  // Rina: one late order, one due tomorrow (at risk) that Tanim helps on, one in QC. Tanim: one far off whose thread
  // waits on Operation. A Maintenance project of Rina's has an open Client issue.
  await project('Late', { assigneeId: rina.id, deadlineAt: new Date(now - DAY) });
  await project('Soon', { assigneeId: rina.id, deadlineAt: new Date(now + DAY) });
  await project('Qc', { assigneeId: rina.id, opsStage: 'QC', deadlineAt: new Date(now + 5 * DAY) });
  await project('Far', { assigneeId: tanim.id, deadlineAt: new Date(now + 9 * DAY) });
  await project('Maint', null, 'MAINTENANCE');
  await prisma.projectHelper.createMany({
    data: [
      { projectId: projects.Soon, userId: tanim.id, addedById: lead.id },
      { projectId: projects.Maint, userId: rina.id, addedById: lead.id },
    ],
  });
  await prisma.threadTurn.create({ data: { projectId: projects.Far, side: 'OPERATION', since: new Date(now - HOUR) } });
  // A thread waiting on Sales is not an open ticket of Operation.
  await prisma.threadTurn.create({ data: { projectId: projects.Late, side: 'SALES', since: new Date(now - HOUR) } });
  await prisma.ticket.create({ data: { projectId: projects.Maint, type: 'CLIENT_ISSUE', ownerSide: 'OPERATION', openedById: lead.id } });
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `LM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.threadTurn.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('GET /work/my-projects: the row flags (T-347)', () => {
  it('marks at risk with the Due soon rule and open tickets with the Operation turn or an open Client issue', async () => {
    const d = await read(lead);
    const flag = (k: 'atRisk' | 'openTicket') => d.running.filter((r) => r[k]).map((r) => nameOf(r.projectId)).sort();
    expect(flag('atRisk')).toEqual(['Soon']);
    expect(flag('openTicket')).toEqual(['Far']);
    expect(d.running.find((r) => r.projectId === projects.Late)).toMatchObject({ late: true, atRisk: false, openTicket: false });
    expect(d.maintenance.find((r) => r.projectId === projects.Maint)?.openTicket).toBe(true);
    expect(d.counts).toMatchObject({ running: 4, late: 1, atRisk: 1, qcWaiting: 1, maintenance: 1 });
    expect(d.counts).not.toHaveProperty('openTickets');
  });

  it('lists the assignee and the helpers as the people of a row', async () => {
    const d = await read(lead);
    const soon = d.running.find((r) => r.projectId === projects.Soon);
    expect(soon?.people.map((p) => p.id).sort()).toEqual([rina.id, tanim.id].sort());
  });
});

describe('GET /work/my-projects: one row per member (T-347)', () => {
  it('gives a Lead every member, worst first, a shared project counted for each person', async () => {
    const d = await read(lead);
    expect(d.role).toBe('LEAD');
    const ids = d.members.map((m) => m.person.id);
    expect(ids).toEqual(expect.arrayContaining([lead.id, rina.id, tanim.id, idle.id]));
    expect(ids[0]).toBe(rina.id);
    expect(d.members.find((m) => m.person.id === rina.id)).toMatchObject({ teamId: team, activeOrders: 3, maintenance: 1, late: 1, atRisk: 1, qcWaiting: 1 });
    expect(d.members.find((m) => m.person.id === tanim.id)).toMatchObject({ activeOrders: 2, maintenance: 0, late: 0, atRisk: 1, qcWaiting: 0 });
    expect(d.members.find((m) => m.person.id === idle.id)).toMatchObject({ activeOrders: 0, maintenance: 0, late: 0, atRisk: 0, qcWaiting: 0 });
  });

  it('makes every figure equal the rows of that person’s list', async () => {
    for (const who of [lead, manager]) {
      const d = await read(who);
      for (const m of d.members) {
        const { person, teamId: _t, ...figures } = m;
        expect(figures).toEqual(fromRows(d, person.id));
      }
    }
  });

  it('gives a Manager the same rows for a team they open, and a Member no member rows', async () => {
    const one = await read(manager, `?teamId=${team}`);
    expect(one.members.find((m) => m.person.id === rina.id)?.activeOrders).toBe(3);
    const member = await read(rina);
    expect(member.role).toBe('MEMBER');
    expect(member.members).toEqual([]);
    expect(member.counts).toMatchObject({ running: 3, late: 1, atRisk: 1, qcWaiting: 1, maintenance: 1 });
  });
});
