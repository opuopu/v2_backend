import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-278 / ADR 0060 §5.2: the minute job (auto release, Nobody holding). Real database; the clock is passed in.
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

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { autoReleaseSessions, nobodyHoldingAlerts } from '../../src/modules/Shift/shiftAuto.service';

const tag = randomUUID().slice(0, 8);
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret');
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `AR-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ar-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let member: U, closer: U, lead: U, leadB: U;
let teamA = '';
let teamB = '';
let shiftId = '';
let sessionId = '';
let closedSessionId = '';
const units: string[] = [];
const prof: Record<string, string> = {};
const projects: string[] = [];

// Night shift 22:00-06:00 Dhaka (UTC+6). Night of 10 Jan 2026: starts 16:00Z, ends 00:00Z on 11 Jan.
const at = (iso: string) => new Date(iso);
const SHIFT_START = '2026-01-10T16:00:00.000Z';
const PLANNED_END = '2026-01-11T00:00:00.000Z';

const nobodyAlerts = (userId: string) =>
  prisma.notification.findMany({ where: { recipientId: userId, type: 'NOBODY_HOLDING', payload: { path: ['shiftId'], equals: shiftId } } });

beforeAll(async () => {
  [member, closer, lead, leadB] = await Promise.all(['Member', 'Closer', 'Lead', 'LeadB'].map(mk));
  const salesDept =
    (await prisma.orgUnit.findFirst({ where: { departmentKind: 'SALES', type: 'DEPARTMENT' }, select: { id: true } }))?.id ??
    (await prisma.orgUnit.create({ data: { name: `SALES ${tag}`, type: 'DEPARTMENT', departmentKind: 'SALES' }, select: { id: true } })).id;
  const line = (await prisma.orgUnit.create({ data: { name: `AR line ${tag}`, type: 'SERVICE_LINE', parentId: salesDept }, select: { id: true } })).id;
  teamA = (await prisma.orgUnit.create({ data: { name: `AR A ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  teamB = (await prisma.orgUnit.create({ data: { name: `AR B ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(teamA, teamB, line);
  await prisma.membership.createMany({
    data: [
      { userId: member.id, unitId: teamA },
      { userId: closer.id, unitId: teamA },
      { userId: lead.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
    ],
  });
  for (const [n, team] of [['free', teamA], ['held', teamA], ['idle', teamA], ['other', teamB]] as const) {
    prof[n] = (await prisma.profile.create({ data: { name: `ar_${tag}_${n}`, salesTeamId: team }, select: { id: true } })).id;
  }
  for (const n of ['free', 'held', 'other']) {
    const p = await prisma.project.create({
      data: { profileId: prof[n], profileName: `ar_${tag}_${n}`, clientUserId: `AR${tag}-${n}`, status: 'WIP', rowHash: 'x', lastSyncedAt: new Date(), workOpen: true },
      select: { id: true },
    });
    projects.push(p.id);
  }
  shiftId = (await prisma.shift.create({ data: { name: `AR Night ${tag}`, startTime: '22:00', endTime: '06:00' }, select: { id: true } })).id;
  sessionId = (
    await prisma.shiftSession.create({ data: { userId: member.id, shiftId, startedAt: at(SHIFT_START), plannedEndAt: at(PLANNED_END) }, select: { id: true } })
  ).id;
  await prisma.profileHold.create({ data: { profileId: prof.held, userId: member.id, shiftId, shiftSessionId: sessionId, startedAt: at(SHIFT_START) } });
  // A session End shift already closed: the job must leave it alone.
  closedSessionId = (
    await prisma.shiftSession.create({
      data: { userId: closer.id, shiftId, startedAt: at(SHIFT_START), plannedEndAt: at(PLANNED_END), endedAt: at('2026-01-10T20:00:00.000Z'), endedReason: 'END_SHIFT' },
      select: { id: true },
    })
  ).id;
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = [member, closer, lead, leadB].filter(Boolean).map((u) => u.id);
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'nobody-holding:' }, AND: { key: { contains: shiftId } } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [sessionId, closedSessionId] } } });
  const holds = await prisma.profileHold.findMany({ where: { userId: { in: userIds } }, select: { id: true } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: holds.map((h) => h.id) } } });
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { id: { in: Object.values(prof) } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const u of units) await prisma.orgUnit.deleteMany({ where: { id: u } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
});

describe('Nobody holding list (Lead Home)', () => {
  it('shows only the Lead team profiles with open projects and no holder', async () => {
    const res = await request(app).get('/api/v1/shifts/nobody-holding').set({ Authorization: token(lead.id) });
    expect(res.status).toBe(200);
    const ids = res.body.data.profiles.map((p: { profileId: string }) => p.profileId);
    expect(ids).toContain(prof.free);
    expect(ids).not.toContain(prof.held);
    expect(ids).not.toContain(prof.idle);
    expect(ids).not.toContain(prof.other);
    expect(res.body.data.profiles.find((p: { profileId: string }) => p.profileId === prof.free).openProjects).toBe(1);
  });

  it('refuses a member who leads nothing', async () => {
    const res = await request(app).get('/api/v1/shifts/nobody-holding').set({ Authorization: token(member.id) });
    expect(res.status).toBe(403);
  });
});

describe('Nobody holding alert', () => {
  it('does not fire 29 minutes into the shift', async () => {
    await nobodyHoldingAlerts(at('2026-01-10T16:29:00.000Z'), [teamA, teamB]);
    expect(await nobodyAlerts(lead.id)).toHaveLength(0);
  });

  it('fires once per profile at 30 minutes, to the Lead only', async () => {
    await nobodyHoldingAlerts(at('2026-01-10T16:30:00.000Z'), [teamA, teamB]);
    await nobodyHoldingAlerts(at('2026-01-10T16:30:00.000Z'), [teamA, teamB]);
    await nobodyHoldingAlerts(at('2026-01-10T16:45:00.000Z'), [teamA, teamB]);
    const rows = await nobodyAlerts(lead.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ profileId: prof.free, text: `Nobody holding: ar_${tag}_free` });
    expect(await nobodyAlerts(member.id)).toHaveLength(0);
    // Team B's Lead hears only about team B's profile.
    const b = await nobodyAlerts(leadB.id);
    expect(b.map((r) => (r.payload as { profileId: string }).profileId)).toEqual([prof.other]);
  });

  it('treats after midnight as the same overnight shift, and the next night as a new one', async () => {
    await nobodyHoldingAlerts(at('2026-01-10T19:30:00.000Z'), [teamA]); // 01:30 Dhaka, same night
    await nobodyHoldingAlerts(at('2026-01-11T00:10:00.000Z'), [teamA]); // 06:10 Dhaka, shift over
    expect(await nobodyAlerts(lead.id)).toHaveLength(1);
    await nobodyHoldingAlerts(at('2026-01-11T16:30:00.000Z'), [teamA]); // next night, 30 minutes in
    expect(await nobodyAlerts(lead.id)).toHaveLength(2);
  });
});

describe('Auto release', () => {
  it('releases nothing one minute before the planned end', async () => {
    await autoReleaseSessions(at('2026-01-10T23:59:00.000Z'));
    const s = await prisma.shiftSession.findUniqueOrThrow({ where: { id: sessionId } });
    expect(s.endedAt).toBeNull();
    expect(await prisma.profileHold.findFirst({ where: { profileId: prof.held, endedAt: null } })).not.toBeNull();
  });

  it('ends the overnight session and its holds at the planned end, once, with audit and events', async () => {
    const now = at('2026-01-11T00:00:00.000Z');
    await autoReleaseSessions(now);
    await autoReleaseSessions(at('2026-01-11T00:01:00.000Z'));

    const s = await prisma.shiftSession.findUniqueOrThrow({ where: { id: sessionId } });
    expect(s.endedReason).toBe('AUTO_SHIFT_END');
    expect(s.endedAt?.toISOString()).toBe(now.toISOString());
    const hold = await prisma.profileHold.findFirstOrThrow({ where: { profileId: prof.held, shiftSessionId: sessionId } });
    expect(hold.endedReason).toBe('AUTO_SHIFT_END');
    expect(hold.endedById).toBeNull();

    const audits = await prisma.auditLog.findMany({ where: { entityId: { in: [sessionId, hold.id] } } });
    expect(audits.filter((a) => a.action === 'SHIFT_END')).toHaveLength(1);
    const rel = audits.filter((a) => a.action === 'HOLD_RELEASE');
    expect(rel).toHaveLength(1);
    expect(rel[0].actorId).toBeNull();

    const events = await prisma.workEvent.findMany({ where: { projectId: projects[1], type: 'HOLD_ENDED' } });
    expect(events).toHaveLength(1);
    expect(events[0].meta).toMatchObject({ reason: 'AUTO_SHIFT_END' });

    const notes = await prisma.notification.findMany({ where: { recipientId: member.id, type: 'SHIFT_AUTO_ENDED' } });
    expect(notes).toHaveLength(1);
    expect(notes[0].payload).toMatchObject({ text: 'Your shift ended. Your profiles were released.' });
  });

  it('leaves a session End shift already closed', async () => {
    const s = await prisma.shiftSession.findUniqueOrThrow({ where: { id: closedSessionId } });
    expect(s.endedReason).toBe('END_SHIFT');
    expect(await prisma.notification.count({ where: { recipientId: closer.id } })).toBe(0);
  });
});
