import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-154 / ADR 0031: client meetings on an update thread. Anyone in the thread's scope schedules one; the
// Operation team's Manager (else the Operation Head) is told, and reminded once 30 minutes before.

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
import { sendMeetingReminders } from '../../src/modules/UpdateSheet/updateMeeting.service';

const tag = randomUUID().slice(0, 8);
const order = (n: string) => `UM-${tag}-${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `UM-${tag}-${name}`, fullName: `Meet ${name}`, email: `um-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, s1: U, s2: U, op: U, manager: U, opHead: U, viewer: U;
const made: { depts: string[]; units: string[]; sources: string[] } = { depts: [], units: [], sources: [] };
let profile1: string, opsTeam: string, opsLine: string, opsDept: string;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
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

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const patch = (as: U, path: string, body: object = {}) => request(app).patch(`/api/v1${path}`).set(auth(as.id)).send(body);
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const schedule = (as: U, id: string, at = inMinutes(24 * 60), note?: string) => post(as, `/updates/${id}/meetings`, { scheduledAt: at, ...(note ? { note } : {}) });
const notes = (type: string, meetingId: string) =>
  prisma.notification.findMany({ where: { type, payload: { path: ['meetingId'], equals: meetingId } }, select: { recipientId: true } });

const thread = async (n: string, units: { teamId: string | null; serviceLineId: string | null }) =>
  (
    await prisma.updateSheetEntry.create({
      data: {
        clientName: `client-${tag}-${n}`, orderNumber: order(n), message: '<p>x</p>', updateTo: 'ORDER_PAGE_UPDATE',
        profileId: profile1, createdById: op.id, ...units,
      },
      select: { id: true },
    })
  ).id;

let t1: string, noTeam: string, deptHeadId: string;

beforeAll(async () => {
  [admin, s1, s2, op, manager, opHead, viewer] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('s1'),
    mk('s2'),
    mk('op'),
    mk('manager'),
    mk('ophead'),
    mk('viewer', { systemRole: 'VIEWER' }),
  ]);
  const sales = await dept('SALES');
  opsDept = await dept('OPERATION');
  const team1 = await unit('Sales team 1', 'TEAM', sales);
  const team2 = await unit('Sales team 2', 'TEAM', sales);
  opsLine = await unit('Ops line', 'SERVICE_LINE', opsDept);
  opsTeam = await unit('Ops team', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: s1.id, unitId: team1 },
      { userId: s2.id, unitId: team2 },
      { userId: op.id, unitId: opsTeam },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
    ],
  });
  // A unit has one Head. The shared Operation department may already have one; the fallback goes to them.
  const existingHead = await prisma.membership.findFirst({ where: { unitId: opsDept, position: 'HEAD' }, select: { userId: true } });
  if (existingHead) deptHeadId = existingHead.userId;
  else {
    await prisma.membership.create({ data: { userId: opHead.id, unitId: opsDept, position: 'HEAD' } });
    deptHeadId = opHead.id;
  }
  invalidateOrgTree();
  profile1 = (await prisma.profile.create({ data: { name: `um_${tag}_one`, salesTeamId: team1 }, select: { id: true } })).id;
  void admin;
  t1 = await thread('t1', { teamId: opsTeam, serviceLineId: opsLine });
  noTeam = await thread('noteam', { teamId: null, serviceLineId: null });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `UM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  // The shared department Head may not be one of ours: remove what these threads sent them too.
  for (const id of [t1, noTeam]) await prisma.notification.deleteMany({ where: { payload: { path: ['updateSheetId'], equals: id } } });
  await prisma.updateSheetEntry.deleteMany({ where: { orderNumber: { startsWith: `UM-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `um_${tag}_` } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('who may schedule', () => {
  it('a Sales member, an Operation member and the Manager in scope can; another sales team and a Viewer cannot', async () => {
    expect((await schedule(s1, t1)).status).toBe(201);
    expect((await schedule(op, t1)).status).toBe(201);
    expect((await schedule(manager, t1)).status).toBe(201);
    expect((await schedule(s2, t1)).status).toBe(404);
    expect((await schedule(viewer, t1)).status).toBe(403);
  });

  it('refuses a time in the past and a note on two lines', async () => {
    expect((await schedule(s1, t1, inMinutes(-5))).status).toBe(400);
    expect((await schedule(s1, t1, inMinutes(60), 'line one\nline two')).status).toBe(400);
  });
});

describe('who is told', () => {
  it('the Manager of the thread’s Operation team, with the meeting in the thread history', async () => {
    const res = await schedule(s1, t1, inMinutes(48 * 60), 'Call about the logo');
    expect(res.status).toBe(201);
    const m = res.body.data as { id: string; note: string };
    expect(m.note).toBe('Call about the logo');
    expect((await notes('MEETING_SCHEDULED', m.id)).map((n) => n.recipientId)).toEqual([manager.id]);
    const logged = await prisma.updateActivity.findFirst({ where: { entryId: t1, type: 'MEETING_SCHEDULED' }, orderBy: { id: 'desc' }, select: { actorId: true, content: true } });
    expect(logged).toMatchObject({ actorId: s1.id });
    expect(logged?.content).toContain('Call about the logo');
  });

  it('the Operation Head when the thread has no Operation team', async () => {
    const res = await schedule(s1, noTeam);
    expect(res.status).toBe(201);
    expect((await notes('MEETING_SCHEDULED', res.body.data.id)).map((n) => n.recipientId)).toContain(deptHeadId);
  });
});

describe('moving and cancelling', () => {
  it('a reschedule tells the Manager and the scheduler; a second cancel is refused', async () => {
    const m = (await schedule(s1, t1)).body.data as { id: string };
    const moved = await patch(op, `/updates/${t1}/meetings/${m.id}`, { scheduledAt: inMinutes(3 * 24 * 60) });
    expect(moved.status).toBe(200);
    expect((await notes('MEETING_CHANGED', m.id)).map((n) => n.recipientId).sort()).toEqual([manager.id, s1.id].sort());
    expect((await patch(s2, `/updates/${t1}/meetings/${m.id}`, { cancel: true })).status).toBe(404);
    expect((await patch(viewer, `/updates/${t1}/meetings/${m.id}`, { cancel: true })).status).toBe(403);
    expect((await patch(s1, `/updates/${t1}/meetings/${m.id}`, { cancel: true })).status).toBe(200);
    expect((await patch(s1, `/updates/${t1}/meetings/${m.id}`, { cancel: true })).status).toBe(409);
    expect((await patch(s1, `/updates/${noTeam}/meetings/${m.id}`, { cancel: true })).status).toBe(404);
  });
});

describe('the reminder', () => {
  it('fires once for a meeting within 30 minutes, and never for a cancelled one', async () => {
    const soon = (await schedule(s1, t1, inMinutes(20))).body.data as { id: string };
    const dropped = (await schedule(s1, t1, inMinutes(25))).body.data as { id: string };
    await patch(s1, `/updates/${t1}/meetings/${dropped.id}`, { cancel: true });
    const later = (await schedule(s1, t1, inMinutes(90))).body.data as { id: string };

    await sendMeetingReminders();
    await sendMeetingReminders();
    expect((await notes('MEETING_REMINDER', soon.id)).map((n) => n.recipientId).sort()).toEqual([manager.id, s1.id].sort());
    expect(await notes('MEETING_REMINDER', dropped.id)).toEqual([]);
    expect(await notes('MEETING_REMINDER', later.id)).toEqual([]);
  });
});

describe('the Meetings list', () => {
  it('shows upcoming meetings on threads the caller can see only', async () => {
    const m = (await schedule(op, t1, inMinutes(5 * 24 * 60))).body.data as { id: string };
    const mine = await get(s1, '/updates/meetings');
    expect(mine.status).toBe(200);
    const rows = mine.body.data as { id: string; clientName: string; scheduledAt: string }[];
    expect(rows.some((r) => r.id === m.id && r.clientName === `client-${tag}-t1`)).toBe(true);
    const times = rows.map((r) => Date.parse(r.scheduledAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect((await get(viewer, '/updates/meetings')).body.data.some((r: { id: string }) => r.id === m.id)).toBe(true);
    expect((await get(s2, '/updates/meetings')).body.data.some((r: { id: string }) => r.id === m.id)).toBe(false);
    const thread = await get(s1, `/updates/meetings?updateId=${t1}`);
    expect(thread.body.data.every((r: { updateId: string }) => r.updateId === t1)).toBe(true);
  });
});
