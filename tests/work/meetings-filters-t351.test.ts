import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-351 / ADR 0089: the meetings list takes projectId, from and to (Dhaka days, inclusive); access is unchanged.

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
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MF-${tag}-${name}`, fullName: name, email: `mf-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const list = async (as: U, qs: string) => {
  const res = await request(app).get(`/api/v1/work/meetings?${qs}`).set(auth(as.id));
  expect(res.status).toBe(200);
  return (res.body.data.items as { id: string }[]).map((m) => m.id);
};

let salesTeam = '', opsA = '', opsB = '';
let admin: U, rakib: U, outsider: U;
let projA = '', projB = '';
let mLate = '', mEarly = '', mB = '';
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };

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
  [admin, rakib, outsider] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Rakib'), mk('Outsider')]);
  const ops = await dept('OPERATION');
  const line = await unit('Operation Department 1', 'SERVICE_LINE', ops);
  const crafters = await unit('Code Crafters', 'TEAM', line);
  const otherOps = await unit('Other ops', 'TEAM', line);
  await prisma.membership.createMany({ data: [{ userId: rakib.id, unitId: crafters }, { userId: outsider.id, unitId: otherOps }] });
  invalidateOrgTree();
  const sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mf ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  made.sources.push(sourceId);
  const project = async (n: string, teamId: string) =>
    (await prisma.project.create({
      data: { orderNumber: `MF-${tag}-${n}`, sourceId, rowHash: n, profileName: `mf_${tag}`, clientUserId: `Client ${n} ${tag}`, deliveredBy: 'x', teamId, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() },
      select: { id: true },
    })).id;
  projA = await project('a', crafters);
  projB = await project('b', otherOps);
  await linkOpsMembers(prisma, { orderNumber: `MF-${tag}-a` }, [rakib.id], true);
  await linkOpsMembers(prisma, { orderNumber: `MF-${tag}-b` }, [outsider.id], true);
  // ADR 0098: both projects belong to one Sales team, through their profile.
  opsA = crafters;
  opsB = otherOps;
  salesTeam = await unit('MF Sales', 'TEAM', await dept('SALES'));
  const prof = await prisma.profile.create({ data: { name: `mf_${tag}`, salesTeamId: salesTeam }, select: { id: true } });
  await prisma.project.updateMany({ where: { id: projA }, data: { profileId: prof.id } });
  invalidateOrgTree();
  const meet = async (projectId: string, at: string) => (await prisma.updateMeeting.create({ data: { projectId, scheduledAt: new Date(at), createdById: admin.id }, select: { id: true } })).id;
  // 2026-01-10 23:59 Dhaka, 2026-01-11 00:00 Dhaka, and 2026-01-10 18:00 Dhaka on the other project.
  mEarly = await meet(projA, '2026-01-10T17:59:00Z');
  mLate = await meet(projA, '2026-01-10T18:00:00Z');
  mB = await meet(projB, '2026-01-10T12:00:00Z');
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: [projA, projB].filter(Boolean) } } });
  await prisma.order.deleteMany({ where: { projectId: { in: [projA, projB].filter(Boolean) } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `MF-${tag}-` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.profile.deleteMany({ where: { name: `mf_${tag}` } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('T-351 · meetings list filters', () => {
  it('filters by project', async () => {
    expect((await list(admin, `when=past&projectId=${projA}`)).sort()).toEqual([mEarly, mLate].sort());
    expect(await list(admin, `when=past&projectId=${projB}`)).toEqual([mB]);
  });

  it('From and To are inclusive Dhaka days', async () => {
    const a = await list(admin, `when=past&projectId=${projA}&from=2026-01-11&to=2026-01-11`);
    expect(a).toEqual([mLate]);
    const b = await list(admin, `when=past&projectId=${projA}&from=2026-01-10&to=2026-01-10`);
    expect(b).toEqual([mEarly]);
    const both = await list(admin, `when=past&projectId=${projA}&from=2026-01-10&to=2026-01-11`);
    expect(both.sort()).toEqual([mEarly, mLate].sort());
    expect(await list(admin, `when=past&projectId=${projA}&from=2026-01-12`)).toEqual([]);
    expect(await list(admin, `when=past&projectId=${projA}&to=2026-01-09`)).toEqual([]);
  });

  it('ignores values that are not valid', async () => {
    const got = await list(admin, `when=past&projectId=${projA}&from=banana&to=2026-13-45`);
    expect(got.sort()).toEqual([mEarly, mLate].sort());
    expect((await list(admin, `when=past&projectId=nope`)).length).toBeGreaterThanOrEqual(3);
  });

  it('keeps the access rules: a project the caller cannot see gives nothing', async () => {
    expect(await list(rakib, `when=past&projectId=${projB}`)).toEqual([]);
    expect((await list(rakib, `when=past&projectId=${projA}`)).sort()).toEqual([mEarly, mLate].sort());
    expect(await list(outsider, `when=past&projectId=${projA}`)).toEqual([]);
  });

  it('ADR 0098: teams of one side are joined with OR, the Operation and Sales filters with AND', async () => {
    expect((await list(admin, `when=past&opsTeamIds=${opsA},${opsB}`)).sort()).toEqual([mEarly, mLate, mB].sort());
    expect((await list(admin, `when=past&salesTeamIds=${salesTeam}`)).sort()).toEqual([mEarly, mLate].sort());
    expect((await list(admin, `when=past&opsTeamIds=${opsA}&salesTeamIds=${salesTeam}`)).sort()).toEqual([mEarly, mLate].sort());
    expect(await list(admin, `when=past&opsTeamIds=${opsB}&salesTeamIds=${salesTeam}`)).toEqual([]);
    // It only narrows: someone else's team gives nothing.
    expect(await list(rakib, `when=past&opsTeamIds=${opsB}`)).toEqual([]);
  });

  it('ADR 0098: the People list filters by unit on the server', async () => {
    const res = await request(app).get(`/api/v1/users?unitId=${opsA}&limit=100`).set(auth(admin.id));
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: U) => u.id)).toEqual([rakib.id]);
  });
});
