import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-305: the Profiles page list carries each profile's default Ops team.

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
const mk = (name: string, over: Record<string, unknown> = {}) =>
  prisma.user.create({
    data: { employeeId: `PD-${tag}-${name}`, fullName: `PD ${name}`, email: `pd-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: { id: string }, member: { id: string };
let opsTeam: string, withTeam: string, without: string;
const units: string[] = [];

beforeAll(async () => {
  [admin, member] = await Promise.all([mk('admin', { systemRole: 'SUPER_ADMIN' }), mk('member')]);
  // One department per kind is allowed, so use the Operation department when it is already there.
  let opsDept = (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id;
  if (!opsDept) {
    opsDept = (await prisma.orgUnit.create({ data: { name: `PD Ops ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
    units.push(opsDept);
  }
  opsTeam = (await prisma.orgUnit.create({ data: { name: `PD Ops Team ${tag}`, type: 'TEAM', parentId: opsDept }, select: { id: true } })).id;
  units.push(opsTeam);
  await prisma.membership.create({ data: { userId: member.id, unitId: opsTeam, position: 'MEMBER' } });
  invalidateOrgTree();
  withTeam = (await prisma.profile.create({ data: { name: `pd_${tag}_with`, defaultOpsTeamId: opsTeam }, select: { id: true } })).id;
  without = (await prisma.profile.create({ data: { name: `pd_${tag}_without` }, select: { id: true } })).id;
});

afterAll(async () => {
  // Rows of this file only (PD-<tag>-admin / PD-<tag>-member), including ones a broken earlier run left behind.
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: 'PD-' }, fullName: { in: ['PD admin', 'PD member'] }, email: { endsWith: '@example.test' } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `pd_${tag}_` } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('GET /profiles/manage · defaultOpsTeamId', () => {
  it('returns the default Ops team of each profile, null when none, and follows a change', async () => {
    const list = () => request(app).get(`/api/v1/profiles/manage?q=pd_${tag}_`).set(auth(admin.id));
    const first = await list();
    expect(first.status).toBe(200);
    const byId = (rows: { id: string; defaultOpsTeamId: string | null }[]) => new Map(rows.map((r) => [r.id, r.defaultOpsTeamId]));
    expect(byId(first.body.data).get(withTeam)).toBe(opsTeam);
    expect(byId(first.body.data).get(without)).toBeNull();

    const set = await request(app).patch(`/api/v1/profiles/${without}/default-ops-team`).set(auth(admin.id)).send({ teamId: opsTeam });
    expect(set.status).toBe(200);
    expect(byId((await list()).body.data).get(without)).toBe(opsTeam);
  });

  it('stays closed to a plain Ops member', async () => {
    expect((await request(app).get('/api/v1/profiles/manage').set(auth(member.id))).status).toBe(403);
  });
});
