import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-353 / ADR 0090: Sales may mark a delivered project as maintenance; the KAM sync keeps it there.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';
import { linkOpsMembers } from '../helpers/opsLink';
import { kamSheet } from '../../src/modules/Work/work.kamImport';
import { kamFillLimiter } from '../../src/modules/Work/work.kamFill';
import { keepsMaintenance } from '../../src/modules/Sync/kam.plan';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MM-${tag}-${name}`, fullName: name, email: `mm-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const holdShifts: string[] = [];
let salesA: U, salesLead: U, salesMgr: U, salesB: U, opsMember: U, opsLead: U, admin: U, viewer: U;
const units: string[] = [];
let sourceId = '';
let squad = '';
let profileId = '';
const squadName = `Mark Squad ${tag}`;
const alpha = `mm_${tag}_alpha`;
const client = (n: number) => `MM${tag}-${n}`;

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Instruction Sheet'];
const row = (c: string, status: string) => ['', `${squadName} | Rifat`, status, '20/11/2026', alpha, c, '$250', 'https://docs.example/x'];
let tab: string[][] = [];

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

const project = async (n: number, status: 'DELIVERED' | 'WIP' | 'MAINTENANCE' = 'DELIVERED') =>
  prisma.project.create({
    data: {
      projectKey: `${client(n).toLowerCase()}|${alpha}`,
      name: `${client(n)} | ${alpha} | $250`,
      clientUserId: client(n),
      profileName: alpha,
      profileId,
      sourceId,
      rowHash: 'h',
      totalValueCents: BigInt(25000),
      instructionUrl: 'https://docs.example/x',
      orderDate: new Date('2026-11-20'),
      teamId: squad,
      serviceLineId: null,
      deliveredBy: squadName,
      status,
      lastSyncedAt: new Date(),
    },
  });

const mark = (as: U, id: string) => request(app).post(`/api/v1/work/projects/${id}/maintenance`).set(auth(as.id)).send({});
const statusOf = async (id: string) => (await prisma.project.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
const flag = async (u: U, id: string) => (await request(app).get(`/api/v1/work/projects/${id}?peek=1`).set(auth(u.id))).body.data?.canMarkMaintenance;

beforeAll(async () => {
  [salesA, salesLead, salesMgr, salesB, opsMember, opsLead] = await Promise.all(['SalesA', 'SalesLead', 'SalesMgr', 'SalesB', 'OpsMember', 'OpsLead'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const opsLine = await unit(`MM ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  squad = await unit(squadName, 'TEAM', opsLine);
  const salesLine = await unit(`MM sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit(`MM sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`MM sales B ${tag}`, 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: salesA.id, unitId: teamA },
      { userId: salesLead.id, unitId: teamA, position: 'HEAD' },
      { userId: salesMgr.id, unitId: salesLine, position: 'HEAD' },
      { userId: salesB.id, unitId: teamB },
      { userId: opsMember.id, unitId: squad },
      { userId: opsLead.id, unitId: squad, position: 'HEAD' },
    ],
  });
  profileId = (await prisma.profile.create({ data: { name: alpha, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, salesA.id, profileId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mm ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `mm ${tag}` });
  kamSheet.readTab = async () => tab;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `MM${tag}-` } }, select: { id: true } })).map((p) => p.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.profile.deleteMany({ where: { name: { startsWith: `mm_${tag}_` } } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('who may mark', () => {
  it('Sales member, Lead, Manager and Super Admin move it and an event is written', async () => {
    for (const [i, u] of [salesA, salesLead, salesMgr, admin].entries()) {
      const p = await project(10 + i);
      expect(await flag(u, p.id)).toBe(true);
      const res = await mark(u, p.id);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ id: p.id, status: 'MAINTENANCE' });
      expect(await statusOf(p.id)).toBe('MAINTENANCE');
      const events = await prisma.workEvent.findMany({ where: { projectId: p.id }, select: { type: true, actorId: true, meta: true } });
      expect(events).toEqual([{ type: 'KAM_STATUS', actorId: u.id, meta: { from: 'DELIVERED', to: 'MAINTENANCE', manual: true } }]);
      // Once in Maintenance the menu item is gone.
      expect(await flag(u, p.id)).toBe(false);
    }
  });

  it('Operation member and Lead, and a Viewer, get 403; another Sales team gets 404', async () => {
    const p = await project(20);
    await linkOpsMembers(prisma, { id: p.id }, [opsMember.id]);
    for (const u of [opsMember, opsLead, viewer]) {
      expect((await mark(u, p.id)).status).toBe(403);
      expect(await flag(u, p.id)).toBe(false);
    }
    expect((await mark(salesB, p.id)).status).toBe(404);
    expect(await statusOf(p.id)).toBe('DELIVERED');
  });

  it('a project that is not delivered answers 409', async () => {
    const p = await project(21, 'WIP');
    const res = await mark(salesA, p.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Only a delivered project can be marked as maintenance.');
    expect(await statusOf(p.id)).toBe('WIP');
    expect(await flag(salesA, p.id)).toBe(false);
  });
});

describe('sync', () => {
  it('Sync from KAM keeps Maintenance while the sheet says Delivered; another sheet status still follows', async () => {
    const p = await project(30);
    expect((await mark(salesA, p.id)).status).toBe(200);
    tab = [HEADER, row(client(30), 'Delivered')];
    await kamFillLimiter.reset(p.id);
    expect((await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(salesA.id)).send({})).status).toBe(200);
    expect(await statusOf(p.id)).toBe('MAINTENANCE');

    tab = [HEADER, row(client(30), 'Revision')];
    await kamFillLimiter.reset(p.id);
    expect((await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(salesA.id)).send({})).status).toBe(200);
    expect(await statusOf(p.id)).toBe('REVISION');
    await kamFillLimiter.reset(p.id);
  });

  it('the rule itself: only Maintenance against a Delivered sheet is kept', () => {
    expect(keepsMaintenance('MAINTENANCE', 'DELIVERED')).toBe(true);
    expect(keepsMaintenance('MAINTENANCE', 'REVISION')).toBe(false);
    expect(keepsMaintenance('WIP', 'DELIVERED')).toBe(false);
  });
});
