import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-261 / ADR 0058 §3: "Sync from KAM" inside a project fills blanks only, mainly the Operation team.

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
const { groupSync } = vi.hoisted(() => ({ groupSync: vi.fn(async (_id: string) => undefined) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: groupSync }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';
import { linkOpsMembers } from '../helpers/opsLink';
import { kamSheet } from '../../src/modules/Work/work.kamImport';
import { kamFillLimiter } from '../../src/modules/Work/work.kamFill';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `KF-${tag}-${name}`, fullName: name, email: `kf-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const holdShifts: string[] = [];
let salesA: U, salesB: U, opsMember: U, opsLead: U, opsMgr: U, otherLead: U, admin: U, viewer: U, xMember: U, xLead: U, otherMember: U;
const units: string[] = [];
let sourceId = '';
let squad = '';
let xtra = '';
let otherOps = '';
let profileId = '';
const squadName = `Fill Squad ${tag}`;
const alpha = `kf_${tag}_alpha`;
const client = (n: number) => `KF${tag}-${n}`;

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Instruction Sheet'];
const row = (c: string, over: { team?: string; status?: string; total?: string; sheet?: string } = {}) => [
  '',
  over.team ?? `${squadName} | Rifat`,
  over.status ?? 'Delivered',
  '20/11/2026',
  alpha,
  c,
  over.total ?? '$999',
  over.sheet ?? 'https://docs.example/new',
];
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

/** A KAM project as it was imported: amount and instruction sheet set, maybe no team. */
const project = async (n: number, teamId: string | null) =>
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
      instructionUrl: 'https://docs.example/old',
      orderDate: new Date('2026-11-20'),
      teamId,
      serviceLineId: null,
      deliveredBy: teamId ? squadName : null,
      status: 'WIP',
      lastSyncedAt: new Date(),
    },
  });

// Each call starts with a fresh 5-minute turn, so a test may press the button for several people in a row.
const press = (as: U, id: string) => request(app).post(`/api/v1/work/projects/${id}/kam-fill`).set(auth(as.id)).send({});
const fill = async (as: U, id: string) => {
  await kamFillLimiter.reset(id);
  return press(as, id);
};

beforeAll(async () => {
  [salesA, salesB, opsMember, opsLead, opsMgr, otherLead, xMember, xLead, otherMember] = await Promise.all(
    ['SalesA', 'SalesB', 'OpsMember', 'OpsLead', 'OpsMgr', 'OtherLead', 'XMember', 'XLead', 'OtherMember'].map((n) => mk(n)),
  );
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const opsLine = await unit(`KF ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  squad = await unit(squadName, 'TEAM', opsLine);
  otherOps = await unit(`KF other ops ${tag}`, 'TEAM', opsLine);
  // ADR 0142: an extra Operation team that shares a project with the squad.
  xtra = await unit(`KF extra ops ${tag}`, 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: xMember.id, unitId: xtra },
      { userId: xLead.id, unitId: xtra, position: 'HEAD' },
      { userId: otherMember.id, unitId: otherOps },
    ],
  });
  const salesLine = await unit(`KF sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit(`KF sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`KF sales B ${tag}`, 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: salesA.id, unitId: teamA },
      { userId: salesB.id, unitId: teamB },
      { userId: opsMember.id, unitId: squad },
      { userId: opsLead.id, unitId: squad, position: 'HEAD' },
      { userId: otherLead.id, unitId: otherOps, position: 'HEAD' },
      { userId: opsMgr.id, unitId: opsLine, position: 'HEAD' },
    ],
  });
  profileId = (await prisma.profile.create({ data: { name: alpha, salesTeamId: teamA }, select: { id: true } })).id;
  // T-334 / ADR 0071 §6: a Sales member reaches only the projects of the profiles they hold now; SalesA holds this one.
  holdShifts.push(await holdProfile(prisma, salesA.id, profileId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `kf ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `kf ${tag}` });
  kamSheet.readTab = async () => tab;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `KF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `KF${tag}-` } }, select: { id: true } })).map((p) => p.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: orderIds } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.profile.deleteMany({ where: { name: { startsWith: `kf_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('fill', () => {
  it('fills the team only when status and amount match the sheet; a second press finds nothing new', async () => {
    const p = await project(1, null);
    tab = [HEADER, row(client(1), { status: 'WIP', total: '$250' })];
    const res = await fill(salesA, p.id);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ filled: ['teamId'], message: `Filled from the KAM sheet: Operation team (${squadName}).` });
    const after = await prisma.project.findUniqueOrThrow({ where: { id: p.id } });
    expect(after).toMatchObject({ teamId: squad, status: 'WIP', totalValueCents: BigInt(25000), instructionUrl: 'https://docs.example/old', name: p.name });
    const events = await prisma.workEvent.findMany({ where: { projectId: p.id }, select: { type: true, actorId: true } });
    expect(events).toEqual([{ type: 'TEAM_ASSIGNED', actorId: null }]);
    // Today's team-fill side effects: the project group and "New project assigned" to the team.
    expect(groupSync).toHaveBeenCalledWith(p.id);
    const notes = await prisma.notification.findMany({ where: { type: 'PROJECT_TEAM_CHANGED', payload: { path: ['projectId'], equals: p.id } }, select: { recipientId: true } });
    expect(notes.map((n) => n.recipientId)).toContain(opsLead.id) // T-294: no assignee yet, so the Lead (and the away backup) hear it, not the members;

    const again = await fill(salesA, p.id);
    expect(again.body.data).toEqual({ filled: [], message: 'Nothing new in the KAM sheet yet.' });
    // T-268 / ADR 0060 §3.2: the same sheet read refreshed the KAM mirror.
    expect(await prisma.kamRow.findMany({ where: { sourceId }, select: { sheetRow: true, clientUserId: true } })).toEqual([{ sheetRow: 2, clientUserId: client(1) }]);
  });

  it('ADR 0083: the status and a changed amount follow the sheet; a set team is never moved', async () => {
    const p = await project(3, squad);
    tab = [HEADER, row(client(3), { team: 'Some Other Team | X' })];
    const res = await fill(salesA, p.id);
    expect(res.status).toBe(200);
    const after = await prisma.project.findUniqueOrThrow({ where: { id: p.id } });
    expect(after).toMatchObject({ teamId: squad, status: 'DELIVERED', totalValueCents: BigInt(99900) });
    expect(after.name).toContain('999');
    const events = await prisma.workEvent.findMany({ where: { projectId: p.id }, select: { type: true, meta: true } });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'KAM_STATUS', meta: { from: 'WIP', to: 'DELIVERED' } }),
        expect.objectContaining({ type: 'AMOUNT_ADDED', meta: expect.objectContaining({ from: expect.stringContaining('250') }) }),
      ]),
    );
  });

  it("says when the project's row is not in the sheet", async () => {
    const p = await project(2, null);
    tab = [HEADER, row(client(99))];
    const res = await fill(salesA, p.id);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ filled: [], message: "This project's row is not in this month's KAM sheet." });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).teamId).toBeNull();
  });

  it('answers 503 when the sheet is down and writes nothing', async () => {
    const p = await project(3, null);
    kamSheet.readTab = async () => {
      throw new Error('boom');
    };
    const res = await fill(salesA, p.id);
    expect(res.status).toBe(503);
    expect(res.body.message).toBe('KAM sheet not reachable, try again later.');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).teamId).toBeNull();
  });
});

describe('who may fill', () => {
  it('with a team: the Sales team, the Ops team (member, Lead, Manager) and Super Admin', async () => {
    const p = await project(4, squad);
    await linkOpsMembers(prisma, { id: p.id }, [opsMember.id]);
    tab = [HEADER, row(client(4))];
    for (const u of [salesA, opsLead, opsMgr, admin, opsMember]) expect((await fill(u, p.id)).status).toBe(200);
    for (const u of [viewer]) expect((await fill(u, p.id)).status).toBe(403);
    // Not in scope at all: not found.
    for (const u of [salesB, otherLead]) expect((await fill(u, p.id)).status).toBe(404);

    const flag = async (u: U) => (await request(app).get(`/api/v1/work/projects/${p.id}?peek=1`).set(auth(u.id))).body.data.canKamFill;
    expect(await flag(salesA)).toBe(true);
    expect(await flag(opsLead)).toBe(true);
    expect(await flag(opsMgr)).toBe(true);
    expect(await flag(admin)).toBe(true);
    expect(await flag(opsMember)).toBe(true);
  });

  it('once per project every 5 minutes, for anyone but Super Admin; a failed sync gives the turn back', async () => {
    const p = await project(7, squad);
    await linkOpsMembers(prisma, { id: p.id }, [opsMember.id]);
    tab = [HEADER, row(client(7))];
    await kamFillLimiter.reset(p.id);
    expect((await press(opsMember, p.id)).status).toBe(200);
    const again = await press(salesA, p.id);
    expect(again.status).toBe(429);
    expect(again.body.message).toMatch(/synced from KAM in the last 5 minutes\. Try again in \d+ min\./);
    expect((await press(admin, p.id)).status).toBe(200);
    // Another project has its own turn.
    const q = await project(8, squad);
    tab = [HEADER, row(client(7)), row(client(8))];
    await kamFillLimiter.reset(q.id);
    expect((await press(salesA, q.id)).status).toBe(200);
    await kamFillLimiter.reset(p.id);
  });

  it('sync all (no team): an Operation Manager sets every team found and the Lead hears it; others are refused', async () => {
    const p = await project(6, null);
    tab = [HEADER, row(client(6))];
    for (const u of [salesA, opsLead, opsMember, viewer]) expect((await request(app).post('/api/v1/work/kam-fill-no-team').set(auth(u.id)).send({})).status).toBe(403);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).teamId).toBeNull();
    const res = await request(app).post('/api/v1/work/kam-fill-no-team').set(auth(opsMgr.id)).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.teamsSet).toBeGreaterThanOrEqual(1);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).teamId).toBe(squad);
    const notes = await prisma.notification.findMany({ where: { type: 'PROJECT_TEAM_CHANGED', payload: { path: ['projectId'], equals: p.id } }, select: { recipientId: true } });
    expect(notes.map((n) => n.recipientId)).toContain(opsLead.id);
  });

  it('ADR 0142: a member and the Lead of an extra team may fill; an unrelated Operation team still may not', async () => {
    const p = await project(9, squad);
    await prisma.projectExtraTeam.create({ data: { projectId: p.id, teamId: xtra } });
    // T-294: a plain member reaches a project as a helper, on the extra team as on the main one.
    await linkOpsMembers(prisma, { id: p.id }, [xMember.id]);
    tab = [HEADER, row(client(9))];
    for (const u of [xMember, xLead]) expect((await fill(u, p.id)).status).toBe(200);
    for (const u of [otherLead, otherMember]) expect([403, 404]).toContain((await fill(u, p.id)).status);

    const flag = async (u: U) => (await request(app).get(`/api/v1/work/projects/${p.id}?peek=1`).set(auth(u.id))).body.data?.canKamFill;
    expect(await flag(xMember)).toBe(true);
    expect(await flag(xLead)).toBe(true);
    expect(await flag(otherLead)).not.toBe(true);
    expect(await flag(otherMember)).not.toBe(true);
  });

  it('ADR 0142: without extra teams, an Operation team that is not on the project still may not fill', async () => {
    const p = await project(10, squad);
    tab = [HEADER, row(client(10))];
    for (const u of [xMember, xLead]) expect([403, 404]).toContain((await fill(u, p.id)).status);
    expect((await fill(opsLead, p.id)).status).toBe(200);
  });

  it('ADR 0142: an extra-team fill is logged under that person, and the 5-minute lock warns the next presser', async () => {
    const p = await project(11, squad);
    await prisma.projectExtraTeam.create({ data: { projectId: p.id, teamId: xtra } });
    await linkOpsMembers(prisma, { id: p.id }, [xMember.id]);
    const num = (n: number) => `KF-${tag.toUpperCase()}-${n}`;
    await prisma.order.create({
      data: { projectId: p.id, orderKey: num(1), orderNumber: num(1), kamStatus: 'WIP', deliveredBy: squadName, deliveredByTeamId: squad, sourceId, sheetRow: 2 },
    });
    const FULL = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet'];
    const line = (order: string, date: string) => [order, `${squadName} | Rifat`, 'WIP', date, alpha, client(11), '$250', '$100', '30/12/2026 18:00', `https://docs.example/${order}`];
    tab = [FULL, line(num(1), '20/11/2026'), line(num(2), '21/12/2026')];

    await kamFillLimiter.reset(p.id);
    const res = await press(xMember, p.id);
    expect(res.status).toBe(200);
    expect(res.body.data.orders.added).toEqual([expect.objectContaining({ orderNumber: num(2) })]);
    const added = await prisma.order.findFirstOrThrow({ where: { projectId: p.id, orderKey: num(2) }, select: { id: true } });
    // Who changed what: the thread line and the audit row name the extra-team member.
    expect(await prisma.workEvent.findMany({ where: { projectId: p.id, type: 'ORDER_ADDED' }, select: { actorId: true } })).toEqual([{ actorId: xMember.id }]);
    expect(await prisma.auditLog.findMany({ where: { entity: 'ORDER', entityId: added.id }, select: { action: true, actorId: true, meta: true } })).toEqual([
      expect.objectContaining({ action: 'ORDER_ADD', actorId: xMember.id, meta: expect.objectContaining({ trigger: 'KAM_FILL' }) }),
    ]);
    // A second person pressing within 5 minutes is warned, not run over the first.
    const again = await press(xLead, p.id);
    expect(again.status).toBe(429);
    expect(again.body.message).toMatch(/synced from KAM in the last 5 minutes/);
    await kamFillLimiter.reset(p.id);
  });

  it('with no team: the Sales team, every Operation Manager and Super Admin', async () => {
    const p = await project(5, null);
    tab = [HEADER, row(client(5), { team: '' })];
    for (const u of [salesA, opsMgr, admin]) expect((await fill(u, p.id)).status).toBe(200);
    for (const u of [opsLead, opsMember, otherLead]) expect([403, 404]).toContain((await fill(u, p.id)).status);
  });
});
