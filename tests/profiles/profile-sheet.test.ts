import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0102 §17: a new profile must be in the KAM sheet. §18: the Super Admin corrects a person's name.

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
import AppError from '../../src/errors/AppError';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { profileSheet } from '../../src/modules/Profile/profile.sheet';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const mk = (name: string, over: Record<string, unknown> = {}) =>
  prisma.user.create({ data: { employeeId: `PS-${tag}-${name}`, fullName: `PS ${name}`, email: `ps-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });
const sheet = (...names: string[]) => new Map(names.map((n) => [n.toLowerCase(), { name: n, orders: 2 }]));
const N = (n: string) => `PS ${tag} ${n}`;

let admin: { id: string }, lead: { id: string }, gone: { id: string };
let team = '';
let dept = '';
let madeDept = false;
let live = vi.fn();

beforeAll(async () => {
  [admin, lead, gone] = await Promise.all([mk('admin', { systemRole: 'SUPER_ADMIN' }), mk('lead'), mk('gone', { deletedAt: new Date() })]);
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'SALES', type: 'DEPARTMENT' }, select: { id: true } });
  madeDept = !found;
  dept = found?.id ?? (await prisma.orgUnit.create({ data: { name: `Sales ${tag}`, type: 'DEPARTMENT', departmentKind: 'SALES' }, select: { id: true } })).id;
  team = (await prisma.orgUnit.create({ data: { name: `PS team ${tag}`, type: 'TEAM', parentId: dept }, select: { id: true } })).id;
  await prisma.membership.create({ data: { userId: lead.id, unitId: team, position: 'HEAD' } });
  invalidateOrgTree();
});
beforeEach(() => {
  live = vi.fn(async () => sheet(N('Cake Fiverr')));
  profileSheet.saved = async () => sheet(N('Cake Fiverr'));
  profileSheet.live = live as typeof profileSheet.live;
});
afterAll(async () => {
  const ids = [admin.id, lead.id, gone.id];
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `PS ${tag}` } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.orgUnit.delete({ where: { id: team } });
  if (madeDept) await prisma.orgUnit.delete({ where: { id: dept } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const add = (names: string, as = lead) => request(app).post(`/api/v1/teams/${team}/profiles`).set(auth(as.id)).send({ names });
const count = (name: string) => prisma.profile.count({ where: { name } });

describe('a new profile, in the KAM sheet or not (ADR 0138)', () => {
  it('a Sales lead adds names the sheet does not have; the same name again is not added twice', async () => {
    const res = await add(`${N('Off Sheet Lead')}, ${N('Off Sheet Two')}`);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await count(N('Off Sheet Lead'))).toBe(1);
    expect(await count(N('Off Sheet Two'))).toBe(1);
    await add(N('off sheet LEAD'));
    expect(await prisma.profile.count({ where: { name: { equals: N('Off Sheet Lead'), mode: 'insensitive' } } })).toBe(1);
  });

  it('T-410: the Super Admin may add a name the sheet does not have, with or without a team; the hint says it is not there', async () => {
    const hint = await request(app).get(`/api/v1/profiles/sheet-name?name=${encodeURIComponent(N('Off Sheet'))}`).set(auth(admin.id));
    expect(hint.status).toBe(200);
    expect(hint.body.data).toEqual({ found: false, name: null, inPortal: null });
    const found = await request(app).get(`/api/v1/profiles/sheet-name?name=${encodeURIComponent(N('cake fiverr'))}`).set(auth(admin.id));
    expect(found.body.data).toMatchObject({ found: true, name: N('Cake Fiverr') });
    expect((await request(app).post('/api/v1/profiles').set(auth(admin.id)).send({ name: N('Off  Sheet') })).status).toBe(201);
    expect(await count(N('Off Sheet'))).toBe(1);
    // No duplicate: the same name again, in any case or spacing, is refused, and the hint names it.
    expect((await request(app).post('/api/v1/profiles').set(auth(admin.id)).send({ name: N('off sheet') })).status).toBe(409);
    expect(await count(N('Off Sheet'))).toBe(1);
    const dup = await request(app).get(`/api/v1/profiles/sheet-name?name=${encodeURIComponent(N('OFF sheet'))}`).set(auth(admin.id));
    expect(dup.body.data.inPortal).toBe(N('Off Sheet'));
    expect((await add(N('Off Team'), admin)).status).toBe(200);
    expect(await count(N('Off Team'))).toBe(1);
    // ADR 0138: a Sales lead may too.
    expect((await add(N('Lead Typo'))).status).toBe(200);
    expect(await count(N('Lead Typo'))).toBe(1);
  });

  it('offers the sheet name, then adds it with the spelling of the sheet without reading the sheet again', async () => {
    const before = (await request(app).get('/api/v1/profiles/options').set(auth(lead.id))).body.data.newInSheet;
    expect(before).toContainEqual({ name: N('Cake Fiverr'), orderCount: 2 });
    expect((await add(N('cake  FIVERR'))).status).toBe(200);
    expect(await count(N('Cake Fiverr'))).toBe(1);
    expect(live).not.toHaveBeenCalled();
    const after = (await request(app).get('/api/v1/profiles/options').set(auth(lead.id))).body.data.newInSheet;
    expect(after).toEqual([]);
  });

  it('finds a row typed in the sheet a minute ago', async () => {
    live.mockResolvedValue(sheet(N('Brand New')));
    expect((await request(app).post('/api/v1/profiles').set(auth(admin.id)).send({ name: N('brand new') })).status).toBe(201);
    expect(await count(N('Brand New'))).toBe(1);
  });

  it('a profile the portal has already needs no sheet row; an unreadable sheet falls back to the typed name (ADR 0117)', async () => {
    live.mockRejectedValue(new AppError(503, 'The sheet cannot be read'));
    expect((await add(N('Brand New'))).status).toBe(200);
    expect((await add(N('Other'))).status).toBe(200);
    expect(await count(N('Other'))).toBe(1);
    live.mockRejectedValue(new AppError(409, 'No KAM sheet is set for this month yet.'));
    expect((await request(app).post('/api/v1/profiles').set(auth(admin.id)).send({ name: N('Typed Here') })).status).toBe(201);
    expect(await count(N('Typed Here'))).toBe(1);
  });
});

describe('PATCH /users/:id', () => {
  const rename = (as: { id: string }, id: string, body: object) => request(app).patch(`/api/v1/users/${id}`).set(auth(as.id)).send(body);
  it('the Super Admin corrects a name; the change is in the audit log', async () => {
    const res = await rename(admin, lead.id, { fullName: '  Rakib   Hasan ' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ id: lead.id, name: 'Rakib Hasan' });
    const row = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'USER', entityId: lead.id, actorId: admin.id } });
    expect(row.changes).toEqual({ before: { fullName: 'PS lead' }, after: { fullName: 'Rakib Hasan' } });
  });
  it('ADR 0139: the Super Admin changes their own name', async () => {
    const before = (await prisma.user.findUniqueOrThrow({ where: { id: admin.id }, select: { fullName: true } })).fullName;
    try {
      const res = await rename(admin, admin.id, { fullName: '  Md   Kamruzzaman ' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toEqual({ id: admin.id, name: 'Md Kamruzzaman' });
    } finally {
      await prisma.user.update({ where: { id: admin.id }, data: { fullName: before } });
    }
  });
  it('nobody else may, an empty or extra field is refused, a deleted person is not found', async () => {
    expect((await rename(lead, lead.id, { fullName: 'X' })).status).toBe(403);
    expect((await rename(admin, lead.id, { fullName: '   ' })).status).toBe(400);
    expect((await rename(admin, lead.id, { fullName: 'X', systemRole: 'SUPER_ADMIN' })).status).toBe(400);
    expect((await rename(admin, gone.id, { fullName: 'X' })).status).toBe(404);
  });
});
