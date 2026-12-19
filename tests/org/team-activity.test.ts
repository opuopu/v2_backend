import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-175 follow-up: team activity log, member status and the canManage flag, field hiding. Real database.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

vi.mock('../../src/modules/Profile/profile.sheet', async () => (await import('../helpers/profileSheet')).anySheet);
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `TA-${tag}-${name}`, fullName: name, email: `ta-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const made: string[] = [];
const reopened: string[] = [];
let ops = '', sales = '', line = '', teamA = '', teamB = '', salesTeam = '';
let admin: U, lineHead: U, tlA: U, tlB: U, memA: U, blockedA: U, mustA: U, outsider: U, salesMgr: U;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true, isActive: true } });
  if (found && !found.isActive) {
    await prisma.orgUnit.update({ where: { id: found.id }, data: { isActive: true } });
    reopened.push(found.id);
  }
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.push(id);
  return id;
};
const join = (userId: string, unitId: string, position: 'HEAD' | 'MEMBER' | 'MANAGER' = 'MEMBER') =>
  prisma.membership.create({ data: { userId, unitId, position } });
const activity = (as: U, teamId: string) => request(app).get('/api/v1/audit/team-activity').query({ teamId }).set(auth(as.id));
const membersOf = (body: { data: { units: { id: string; members: Record<string, unknown>[] }[] } }, teamId: string) =>
  body.data.units.find((u) => u.id === teamId)!.members;

beforeAll(async () => {
  [admin, lineHead, tlA, tlB, memA, blockedA, mustA, outsider, salesMgr] = await Promise.all([
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('LineHead'), mk('TlA'), mk('TlB'), mk('MemA'),
    mk('BlockedA', { accountStatus: 'BLOCKED', mustChangePassword: true }),
    mk('MustA', { mustChangePassword: true, lastLoginAt: new Date('2026-01-02T03:04:05Z') }),
    mk('Outsider'), mk('SalesMgr'),
  ]);
  [ops, sales] = await Promise.all([dept('OPERATION'), dept('SALES')]);
  line = await unit('Line', 'SERVICE_LINE', ops);
  teamA = await unit('Team A', 'TEAM', line);
  teamB = await unit('Team B', 'TEAM', line);
  salesTeam = await unit('Sales team', 'TEAM', sales);
  await Promise.all([
    join(lineHead.id, line, 'HEAD'), join(tlA.id, teamA, 'HEAD'), join(tlB.id, teamB, 'HEAD'), join(memA.id, teamA),
    join(blockedA.id, teamA), join(mustA.id, teamA), join(salesMgr.id, sales, 'MANAGER'),
  ]);
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `TA-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const profileIds = (await prisma.profile.findMany({ where: { salesTeamId: salesTeam }, select: { id: true } })).map((p) => p.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...made, ...userIds, ...profileIds] } }] } });
  await prisma.profile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.membership.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { unitId: { in: made } }] } });
  const units = await prisma.orgUnit.findMany({ where: { id: { in: made } }, select: { id: true, type: true } });
  const order = { TEAM: 0, SERVICE_LINE: 1, DEPARTMENT: 2 } as const;
  for (const u of units.sort((a, b) => order[a.type] - order[b.type])) await prisma.orgUnit.deleteMany({ where: { id: u.id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  if (reopened.length) await prisma.orgUnit.updateMany({ where: { id: { in: reopened } }, data: { isActive: false } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('member rows on the Team page', () => {
  it('shows status, last login and canManage; hides identity from people who cannot manage', async () => {
    const lead = await request(app).get('/api/v1/org-units/team').set(auth(tlA.id));
    expect(lead.status).toBe(200);
    const rows = membersOf(lead.body, teamA);
    const row = (id: string) => rows.find((m) => m.userId === id)!;
    expect(row(blockedA.id)).toMatchObject({ status: 'BLOCKED', mustChangePassword: true, canManage: true });
    expect(row(mustA.id)).toMatchObject({ status: 'MUST_CHANGE_PASSWORD', canManage: true });
    expect(row(mustA.id).lastLoginAt).toBeTruthy();
    expect(row(memA.id)).toMatchObject({ status: 'ACTIVE', canManage: true });
    expect(row(memA.id).employeeId).toBe(`TA-${tag}-MemA`);
    // The Lead cannot act on themselves: no identity fields, no actions.
    expect(row(tlA.id)).toMatchObject({ canManage: false, employeeId: null, email: null });

    const head = await request(app).get('/api/v1/org-units/tree').set(auth(lineHead.id));
    const asHead = membersOf(head.body, teamA).find((m) => m.userId === memA.id)!;
    expect(asHead).toMatchObject({ canManage: true, email: `ta-${tag}-mema@example.test` });
    const teamNode = head.body.data.units.find((u: { id: string }) => u.id === teamA);
    expect(teamNode).toMatchObject({ canMoveProfiles: false, canEditProfiles: false });

    // Super Admin sees the Lead's identity; a Lead of another team never sees team A.
    const sa = await request(app).get('/api/v1/org-units/tree').set(auth(admin.id));
    expect(membersOf(sa.body, teamA).find((m) => m.userId === tlA.id)).toMatchObject({ employeeId: `TA-${tag}-TlA`, canManage: true });
    const other = await request(app).get('/api/v1/org-units/team').set(auth(tlB.id));
    expect(other.body.data.units.map((u: { id: string }) => u.id)).toEqual([teamB]);
  });

  it('gives Sales team profile flags to Super Admin and the Sales Manager', async () => {
    const find = (body: { data: { units: { id: string }[] } }) => body.data.units.find((u) => u.id === salesTeam);
    const sm = await request(app).get('/api/v1/org-units/tree').set(auth(salesMgr.id));
    expect(find(sm.body)).toMatchObject({ canMoveProfiles: true, canEditProfiles: true });
    const sa = await request(app).get('/api/v1/org-units/tree').set(auth(admin.id));
    expect(find(sa.body)).toMatchObject({ canMoveProfiles: true, canEditProfiles: true });
  });
});

describe('GET /audit/team-activity', () => {
  it('lists team actions with the actor, scoped by role', async () => {
    expect((await request(app).post(`/api/v1/users/${memA.id}/block`).set(auth(tlA.id))).status).toBe(200);
    expect((await request(app).post(`/api/v1/users/${memA.id}/unblock`).set(auth(tlA.id))).status).toBe(200);
    expect((await request(app).post(`/api/v1/users/${memA.id}/reset-password`).set(auth(lineHead.id))).status).toBe(200);
    const add = await request(app).post(`/api/v1/teams/${salesTeam}/profiles`).set(auth(admin.id)).send({ names: `Prof${tag}` });
    expect(add.status).toBe(200);
    const profileId = add.body.data.added[0].id;

    const res = await activity(tlA, teamA);
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, total: 3 });
    expect(res.body.data.map((r: { action: string }) => r.action)).toEqual(['RESET_PASSWORD', 'UNBLOCK', 'BLOCK']);
    expect(res.body.data[0]).toMatchObject({ entity: 'USER', entityId: memA.id, teamId: teamA, actor: { id: lineHead.id, fullName: 'LineHead' } });
    expect(typeof res.body.data[0].summary).toBe('string');
    expect(res.body.data[0].changes).toBeUndefined();

    const page = await request(app).get('/api/v1/audit/team-activity').query({ teamId: teamA, limit: 2, page: 2 }).set(auth(admin.id));
    expect(page.body.data).toHaveLength(1);
    expect(page.body.meta).toMatchObject({ page: 2, limit: 2, total: 3, totalPage: 2 });

    for (const as of [lineHead, admin]) expect((await activity(as, teamA)).status).toBe(200);
    for (const as of [tlB, mustA, outsider, salesMgr]) expect((await activity(as, teamA)).status).toBe(403);
    expect((await activity(tlB, teamB)).status).toBe(200);
    expect((await request(app).get('/api/v1/audit/team-activity').set(auth(admin.id))).status).toBe(400);

    const profiles = await activity(salesMgr, salesTeam);
    expect(profiles.status).toBe(200);
    expect(profiles.body.data[0]).toMatchObject({ action: 'PROFILE_ADD', entity: 'PROFILE', entityId: profileId, teamId: salesTeam });
  });
});
