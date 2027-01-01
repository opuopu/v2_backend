import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0148: the profile log shows the last 60 days in numbered pages, and older profile rows are deleted for good.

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
import { removeOldProfileLog } from '../../src/modules/Profile/profile.logRetention';

const tag = randomUUID().slice(0, 8);
const DAY = 86_400_000;
let admin: string, team: string;
const entityIds: string[] = [];
const row = (name: string, createdAt: Date, entity: 'PROFILE' | 'ORDER' = 'PROFILE') => {
  const entityId = randomUUID();
  entityIds.push(entityId);
  return prisma.auditLog.create({ data: { entity, entityId, action: 'PROFILE_ADD', actorId: admin, meta: { name: `pl_${tag}_${name}`, teamId: team }, createdAt }, select: { id: true } });
};
const get = (path: string) => request(app).get(`/api/v1${path}`).set({ Authorization: jwt.sign({ userId: admin, sessionVersion: 0 }, 'test_access_secret') });

beforeAll(async () => {
  admin = (await prisma.user.create({ data: { employeeId: `PL-${tag}`, fullName: 'Profile log admin', email: `pl-${tag}@example.test`, accountStatus: 'ACTIVE', systemRole: 'SUPER_ADMIN' }, select: { id: true } })).id;
  const dept =
    (await prisma.orgUnit.findFirst({ where: { departmentKind: 'SALES', type: 'DEPARTMENT' }, select: { id: true } }))?.id ??
    (await prisma.orgUnit.create({ data: { name: `Sales ${tag}`, type: 'DEPARTMENT', departmentKind: 'SALES' }, select: { id: true } })).id;
  team = (await prisma.orgUnit.create({ data: { name: `PL Team ${tag}`, type: 'TEAM', parentId: dept }, select: { id: true } })).id;
  invalidateOrgTree();
  const now = Date.now();
  for (let i = 0; i < 25; i++) await row(`new${i}`, new Date(now - i * 60_000));
  await row('old', new Date(now - 61 * DAY));
});

afterAll(async () => {
  if (entityIds.length) await prisma.auditLog.deleteMany({ where: { entityId: { in: entityIds } } });
  if (team) await prisma.orgUnit.deleteMany({ where: { id: team } });
  if (admin) await prisma.user.deleteMany({ where: { id: admin } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Profile log pages', () => {
  it('counts only the last 60 days and pages with numbers', async () => {
    const one = await get(`/profiles/log?teamId=${team}&limit=20`);
    expect(one.status).toBe(200);
    expect(one.body.meta).toMatchObject({ page: 1, limit: 20, total: 25, totalPage: 2 });
    expect(one.body.data).toHaveLength(20);
    expect(one.body.data[0].name).toBe(`pl_${tag}_new0`);

    const two = await get(`/profiles/log?teamId=${team}&limit=20&page=2`);
    expect(two.body.meta).toMatchObject({ page: 2, total: 25 });
    const names = two.body.data.map((r: { name: string }) => r.name);
    expect(names).toHaveLength(5);
    expect(names).not.toContain(`pl_${tag}_old`);
    const ids = new Set([...one.body.data, ...two.body.data].map((r: { id: string }) => r.id));
    expect(ids.size).toBe(25);
  });

  it('an empty page past the end', async () => {
    const res = await get(`/profiles/log?teamId=${team}&limit=20&page=3`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.meta.total).toBe(25);
  });
});

describe('Profile log retention', () => {
  it('deletes profile rows older than 60 days and nothing else', async () => {
    // A clock in the year 2000, so only these rows can be old enough.
    const now = new Date('2000-01-01T00:00:00Z');
    const gone = await row('y1999a', new Date('1999-01-01T00:00:00Z'));
    const kept = await row('y1999b', new Date('1999-12-15T00:00:00Z'));
    const order = await row('y1999c', new Date('1999-01-01T00:00:00Z'), 'ORDER');

    expect(await removeOldProfileLog(now)).toBeGreaterThanOrEqual(1);
    const left = (await prisma.auditLog.findMany({ where: { id: { in: [gone.id, kept.id, order.id] } }, select: { id: true } })).map((r) => r.id);
    expect(left).not.toContain(gone.id);
    expect(left).toEqual(expect.arrayContaining([kept.id, order.id]));
  });
});
