import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-152 / ADR 0031: a client has one update thread per profile. New text from either side reopens a done one.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const order = (n: string) => `UR-${tag}-${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `UR-${tag}-${name}`, fullName: `Reopen ${name}`, email: `ur-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, s1: U, s2: U, op: U, outsider: U;
const made: { depts: string[]; units: string[]; sources: string[] } = { depts: [], units: [], sources: [] };
let profile1: string, profile2: string;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.depts.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const move = (as: U, id: string, m: string, body: object = {}) => post(as, `/updates/${id}/${m}`, body);
const send = (as: U, client: string, n: string, profileId: string, message = '<p>Work started</p>') =>
  post(as, '/update-sheet', { profileId, clientName: client, orderNumber: order(n), updateTo: 'ORDER_PAGE_UPDATE', message });
const entry = (id: string) =>
  prisma.updateSheetEntry.findUniqueOrThrow({
    where: { id },
    select: { waitingOn: true, sentAt: true, doneById: true, orderNumber: true, message: true, raisedBySide: true },
  });
const lastType = async (id: string) =>
  (await prisma.updateActivity.findFirst({ where: { entryId: id }, orderBy: { id: 'desc' }, select: { type: true } }))?.type;
const threadsFor = (client: string) => prisma.updateSheetEntry.count({ where: { clientName: { equals: client, mode: 'insensitive' } } });

beforeAll(async () => {
  [admin, s1, s2, op, outsider] = await Promise.all([mk('admin', { systemRole: 'SUPER_ADMIN' }), mk('s1'), mk('s2'), mk('op'), mk('outsider')]);
  const sales = await dept('SALES');
  const ops = await dept('OPERATION');
  const team1 = await unit('Sales team 1', 'TEAM', sales);
  const team2 = await unit('Sales team 2', 'TEAM', sales);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const opsTeam = await unit('Ops team', 'TEAM', opsLine);
  const opsTeam2 = await unit('Ops team 2', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: s1.id, unitId: team1 },
      { userId: s2.id, unitId: team2 },
      { userId: op.id, unitId: opsTeam },
      { userId: outsider.id, unitId: opsTeam2 },
    ],
  });
  await prisma.userToolPermission.createMany({
    data: [
      { userId: op.id, permission: 'UPDATE_SHEET_CREATE', grantedById: admin.id },
      { userId: outsider.id, permission: 'UPDATE_SHEET_CREATE', grantedById: admin.id },
    ],
  });
  invalidateOrgTree();

  const profile = (name: string, salesTeamId: string) =>
    prisma.profile.create({ data: { name: `ur_${tag}_${name}`, salesTeamId }, select: { id: true } }).then((p) => p.id);
  [profile1, profile2] = await Promise.all([profile('one', team1), profile('two', team2)]);

  const year = 2400 + Math.floor(Math.random() * 500);
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(year, 0, 1)), spreadsheetId: 'x', tabName: `ur ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  await prisma.project.createMany({
    data: ['r1', 'r2', 'r3'].map((n) => ({
      orderNumber: order(n), sourceId, rowHash: n, profileName: `ur_${tag}_${n}`, profileId: profile1, clientUserId: `c-${tag}`,
      deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP' as const, orderDate: new Date('2026-11-01'),
      lastSyncedAt: new Date(),
    })),
  });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `UR-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateSheetEntry.deleteMany({ where: { orderNumber: { startsWith: `UR-${tag}-` } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `UR-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ur_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.userToolPermission.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('a done thread reopens', () => {
  it('Operation sends again: same thread, waits on Sales, REOPENED logged', async () => {
    const client = `alpha-${tag}`;
    const first = await send(op, client, 'r1', profile1);
    expect(first.status).toBe(201);
    const id = first.body.data.id as string;
    expect((await move(s1, id, 'sent')).status).toBe(200);
    expect((await entry(id)).waitingOn).toBe('DONE');

    const again = await send(op, client, 'r2', profile1, '<p>Second delivery</p>');
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(id);
    const now = await entry(id);
    expect(now).toMatchObject({ waitingOn: 'SALES', sentAt: null, doneById: null, orderNumber: order('r2'), raisedBySide: 'OPERATION' });
    expect(now.message).toContain('Second delivery');
    expect(await lastType(id)).toBe('REOPENED');
    expect(await threadsFor(client)).toBe(1);
  });

  it('Sales raises a request on it: same thread, waits on Operation', async () => {
    const client = `beta-${tag}`;
    const id = (await send(op, client, 'r1', profile1)).body.data.id as string;
    await move(s1, id, 'sent');

    const req = await send(s1, client, 'r3', profile1, '<p>Client asks for a call</p>');
    expect(req.status).toBe(201);
    expect(req.body.data.id).toBe(id);
    const now = await entry(id);
    expect(now).toMatchObject({ waitingOn: 'OPERATION', raisedBySide: 'SALES' });
    // Sales text goes to the history; the message Sales copies stays Operation's.
    expect(now.message).toContain('Work started');
    expect(await lastType(id)).toBe('REOPENED');
  });

  it('the answer and needs-change moves also reopen a done thread', async () => {
    const id = (await send(op, `gamma-${tag}`, 'r1', profile1)).body.data.id as string;
    await move(s1, id, 'sent');
    expect((await move(s1, id, 'needs-change', { reason: 'Client wants a new colour' })).status).toBe(200);
    expect((await entry(id)).waitingOn).toBe('OPERATION');
    expect(await lastType(id)).toBe('REOPENED');

    expect((await move(op, id, 'answer', { message: '<p>Done in blue</p>' })).status).toBe(200);
    await move(s1, id, 'sent');
    expect((await move(op, id, 'answer', { message: '<p>One more fix</p>' })).status).toBe(200);
    expect((await entry(id)).waitingOn).toBe('SALES');
    expect(await lastType(id)).toBe('REOPENED');
  });
});

describe('an open thread takes the new text', () => {
  it('never creates a second open thread for the client', async () => {
    const client = `delta-${tag}`;
    const id = (await send(op, client, 'r1', profile1)).body.data.id as string;
    // Waiting on Sales already: Operation's new text replaces the message, still waiting on Sales.
    const more = await send(op, client, 'r2', profile1, '<p>Better version</p>');
    expect(more.body.data.id).toBe(id);
    expect(await entry(id)).toMatchObject({ waitingOn: 'SALES' });
    expect((await entry(id)).message).toContain('Better version');
    // Sales writes while it waits on Sales: it goes back to Operation.
    const ask = await send(s1, client, 'r1', profile1, '<p>Client wants changes</p>');
    expect(ask.body.data.id).toBe(id);
    expect((await entry(id)).waitingOn).toBe('OPERATION');
    expect(await lastType(id)).toBe('NEEDS_CHANGE');
    expect(await threadsFor(client)).toBe(1);
  });
});

describe('matching the client', () => {
  it('ignores case and spaces on the same profile, and keeps profiles apart', async () => {
    const id = (await send(op, `Epsilon ${tag}`, 'r1', profile1)).body.data.id as string;
    const same = await send(op, `  epsilon   ${tag.toUpperCase()} `, 'r2', profile1);
    expect(same.body.data.id).toBe(id);
    const otherProfile = await send(op, `Epsilon ${tag}`, 'r1', profile2);
    expect(otherProfile.status).toBe(201);
    expect(otherProfile.body.data.id).not.toBe(id);
  });
});

describe('scope', () => {
  it('another sales team cannot write on the profile at all', async () => {
    const client = `zeta-${tag}`;
    const id = (await send(op, client, 'r1', profile1)).body.data.id as string;
    await move(s1, id, 'sent');
    expect((await send(s2, client, 'r1', profile1)).status).toBe(404);
    expect((await move(s2, id, 'needs-change', { reason: 'x' })).status).toBe(404);
    expect((await entry(id)).waitingOn).toBe('DONE');
  });

  it('an Operation team that cannot see the thread does not reopen it', async () => {
    const client = `eta-${tag}`;
    const id = (await send(op, client, 'r1', profile1)).body.data.id as string;
    await move(s1, id, 'sent');
    expect((await move(outsider, id, 'answer', { message: '<p>x</p>' })).status).toBe(404);
    const theirs = await send(outsider, client, 'r2', profile1);
    expect(theirs.status).toBe(201);
    expect(theirs.body.data.id).not.toBe(id);
    expect((await entry(id)).waitingOn).toBe('DONE');
  });
});
