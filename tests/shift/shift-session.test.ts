import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-276 / ADR 0060 §5: Start shift, add and release mid-shift, End shift, logout release. Real database.
const { sent } = vi.hoisted(() => ({ sent: [] as { name: string; data: any }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (name: string, data: unknown) => {
    sent.push({ name, data });
  },
}));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret');
const auth = (id: string) => ({ Authorization: token(id) });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `SS-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ss-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rahat: U, mitu: U, lead: U, limited: U, otherTeam: U, ops: U, viewer: U, racer1: U, racer2: U;
const units: string[] = [];
let shiftId = '';
const prof: Record<string, string> = {};
let projectId = '';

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

const api = '/api/v1/shifts/session';
const start = (as: U, profileIds: string[], sid = shiftId) => request(app).post(api).set(auth(as.id)).send({ shiftId: sid, profileIds });
const end = (as: U) => request(app).post(`${api}/end`).set(auth(as.id)).send({});
const openHold = (profileId: string) => prisma.profileHold.findFirst({ where: { profileId, endedAt: null } });

beforeAll(async () => {
  [rahat, mitu, lead, limited, otherTeam, ops, racer1, racer2] = await Promise.all(
    ['Rahat', 'Mitu', 'Lead', 'Limited', 'Other', 'Ops', 'RacerOne', 'RacerTwo'].map((n) => mk(n)),
  );
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const salesLine = await unit(`SS sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit(`SS sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`SS sales B ${tag}`, 'TEAM', salesLine);
  const opsLine = await unit(`SS ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  const opsTeam = await unit(`SS ops team ${tag}`, 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: rahat.id, unitId: teamA },
      { userId: mitu.id, unitId: teamA },
      { userId: limited.id, unitId: teamA },
      { userId: racer1.id, unitId: teamA },
      { userId: racer2.id, unitId: teamA },
      { userId: lead.id, unitId: teamA, position: 'HEAD' },
      { userId: otherTeam.id, unitId: teamB },
      { userId: ops.id, unitId: opsTeam },
    ],
  });
  for (const n of ['cake', 'oreo', 'kiwi', 'lime', 'race', 'temp']) {
    prof[n] = (await prisma.profile.create({ data: { name: `ss_${tag}_${n}`, salesTeamId: teamA }, select: { id: true } })).id;
  }
  prof.other = (await prisma.profile.create({ data: { name: `ss_${tag}_other`, salesTeamId: teamB }, select: { id: true } })).id;
  await prisma.profileAllow.create({ data: { userId: limited.id, profileId: prof.kiwi, addedById: lead.id } });
  shiftId = (await prisma.shift.create({ data: { name: `Evening ${tag}`, startTime: '18:00', endTime: '02:00' }, select: { id: true } })).id;
  projectId = (
    await prisma.project.create({
      data: {
        profileId: prof.cake,
        profileName: `ss_${tag}_cake`,
        clientUserId: `SS${tag}-1`,
        status: 'WIP',
        rowHash: 'x',
        lastSyncedAt: new Date(),
        workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  await prisma.workItem.create({ data: { projectId, kind: 'WORK_UPDATE', fromSide: 'OPERATION', status: 'NEW', body: 'q', createdById: ops.id } });
  await prisma.updateMeeting.create({ data: { projectId, scheduledAt: new Date(Date.now() + 2 * 3600_000), createdById: rahat.id } });
  invalidateOrgTree();
});

beforeEach(() => {
  sent.length = 0;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `SS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.updateMeeting.deleteMany({ where: { projectId } });
  await prisma.workItem.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.profileAllow.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ss_${tag}_` } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('start shift', () => {
  it('shows a Leader the team profiles with counts, holder and the handover note; a member only what they hold (ADR 0102)', async () => {
    const plain = await request(app).get(`${api}/start`).set(auth(rahat.id));
    expect(plain.status).toBe(200);
    expect(plain.body.data.profiles).toEqual([]);
    expect(plain.body.data.shifts.length).toBeGreaterThan(0);
    expect(JSON.stringify(plain.body)).not.toContain(`ss_${tag}_`);
    const res = await request(app).get(`${api}/start`).set(auth(lead.id));
    expect(res.status).toBe(200);
    const names = res.body.data.profiles.map((p: { name: string }) => p.name);
    expect(names).toContain(`ss_${tag}_cake`);
    expect(names).not.toContain(`ss_${tag}_other`);
    const cake = res.body.data.profiles.find((p: { id: string }) => p.id === prof.cake);
    expect(cake).toMatchObject({ openProjects: 1, openRequests: 1, meetings: 1, holder: null });
    expect(res.body.data.limited).toBe(false);
    expect(res.body.data.handover.text).toMatch(/^1 open request · 1 meeting \d/);
  });

  it('refuses with nothing ticked', async () => {
    const res = await start(rahat, []);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Tick at least one profile.');
  });

  it('starts with free profiles, writes audit rows and work events, and queues holder.changed', async () => {
    const res = await start(rahat, [prof.cake, prof.oreo]);
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('Shift started. You hold 2 profiles.');
    expect(res.body.data.holds).toHaveLength(2);
    const session = await prisma.shiftSession.findFirstOrThrow({ where: { userId: rahat.id, endedAt: null } });
    expect(session.plannedEndAt.getTime()).toBeGreaterThan(session.startedAt.getTime());
    expect(await prisma.auditLog.count({ where: { actorId: rahat.id, action: 'SHIFT_START', entityId: session.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { actorId: rahat.id, action: 'HOLD_TAKE' } })).toBe(2);
    const ev = await prisma.workEvent.findFirst({ where: { projectId, type: 'HOLD_STARTED' } });
    expect(ev?.meta).toMatchObject({ profileId: prof.cake, userId: rahat.id, isTemporary: false });
    const events = sent.filter((s) => s.data.event?.type === 'holder.changed');
    expect(events).toHaveLength(2);
    expect(events[0].data.userIds).toEqual(expect.arrayContaining([rahat.id, lead.id]));
    const own = await request(app).get(`${api}/start`).set(auth(rahat.id));
    expect(own.body.data.profiles.map((p: { id: string }) => p.id).sort()).toEqual([prof.cake, prof.oreo].sort());
    // The holder shows on the Leader's start page.
    const page = await request(app).get(`${api}/start`).set(auth(lead.id));
    expect(page.body.data.profiles.find((p: { id: string }) => p.id === prof.cake).holder).toMatchObject({ userId: rahat.id, isMe: false });
  });

  it('refuses a second open session', async () => {
    const res = await start(rahat, [prof.lime]);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already on shift/);
  });

  it('does not take a held profile (that is Take over)', async () => {
    const res = await start(mitu, [prof.cake]);
    expect(res.status).toBe(409);
    // ADR 0102: a member reads no name; the Leader does.
    expect(res.body.message).toBe('Someone else holds this profile. Pick another, or take over.');
    const byLead = await start(lead, [prof.cake]);
    expect(byLead.status).toBe(409);
    expect(byLead.body.message).toMatch(new RegExp(`ss_${tag}_cake is held by Rahat ${tag} since \\d{1,2}:\\d{2} [AP]M`));
    expect(await prisma.shiftSession.count({ where: { userId: mitu.id } })).toBe(0);
  });

  it('refuses a profile of another team', async () => {
    const res = await start(mitu, [prof.other]);
    expect(res.status).toBe(403);
    expect(await openHold(prof.other)).toBeNull();
  });

  it('respects the allow list', async () => {
    const page = await request(app).get(`${api}/start`).set(auth(limited.id));
    expect(page.body.data.limited).toBe(true);
    expect(page.body.data.profiles.map((p: { id: string }) => p.id)).toEqual([]);
    const refused = await start(limited, [prof.lime]);
    expect(refused.status).toBe(403);
    expect(refused.body.message).toBe('Your Lead has not given you this profile. Ask your Lead.');
    const ok = await start(limited, [prof.kiwi]);
    expect(ok.status).toBe(201);
    expect((await end(limited)).status).toBe(200);
  });

  it('refuses Ops, Viewer and other-team users', async () => {
    expect((await start(ops, [prof.lime])).status).toBe(403);
    expect((await request(app).get(`${api}/start`).set(auth(ops.id))).status).toBe(403);
    expect((await start(viewer, [prof.lime])).status).toBe(403);
    expect((await request(app).get(`${api}/start`).set(auth(viewer.id))).status).toBe(403);
    expect((await start(otherTeam, [prof.lime])).status).toBe(403);
    expect(await openHold(prof.lime)).toBeNull();
  });

  it('two starts on one profile at once give one hold and one friendly refusal', async () => {
    const [a, b] = await Promise.all([start(racer1, [prof.race]), start(racer2, [prof.race])]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.message).toMatch(/Someone else holds this profile/);
    expect(loser.body.message).not.toMatch(/Prisma|constraint|P2002/i);
    expect(await prisma.profileHold.count({ where: { profileId: prof.race, endedAt: null } })).toBe(1);
    expect(await prisma.shiftSession.count({ where: { userId: loser === a ? racer1.id : racer2.id } })).toBe(0);
    await end(racer1);
    await end(racer2);
  });
});

describe('mid-shift and end', () => {
  it('adds and releases profiles; the session stays open', async () => {
    const add = await request(app).post(`${api}/holds`).set(auth(rahat.id)).send({ profileId: prof.lime });
    expect(add.status).toBe(200);
    expect(add.body.data.holds).toHaveLength(3);
    const rel = await request(app).delete(`${api}/holds/${prof.lime}`).set(auth(rahat.id));
    expect(rel.status).toBe(200);
    expect(rel.body.data.holds).toHaveLength(2);
    const ended = await prisma.profileHold.findFirstOrThrow({ where: { profileId: prof.lime, userId: rahat.id } });
    expect(ended.endedReason).toBe('END_SHIFT');
    expect(await prisma.shiftSession.count({ where: { userId: rahat.id, endedAt: null } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { actorId: rahat.id, action: 'HOLD_RELEASE', entityId: ended.id } })).toBe(1);
    // Releasing a profile I do not hold.
    expect((await request(app).delete(`${api}/holds/${prof.lime}`).set(auth(rahat.id))).status).toBe(404);
  });

  it('End shift ends the session and every hold, the temporary one too', async () => {
    const session = await prisma.shiftSession.findFirstOrThrow({ where: { userId: rahat.id, endedAt: null } });
    await prisma.profileHold.create({
      data: { profileId: prof.temp, userId: rahat.id, shiftId, shiftSessionId: session.id, startedAt: new Date(), isTemporary: true, grantedById: lead.id },
    });
    const state = await request(app).get(api).set(auth(rahat.id));
    expect(state.body.data.holds).toHaveLength(3);
    expect(state.body.data.openRequests).toBe(1);
    const res = await end(rahat);
    expect(res.status).toBe(200);
    expect(res.body.data.ended).toBe(true);
    expect(await prisma.profileHold.count({ where: { userId: rahat.id, endedAt: null } })).toBe(0);
    const holds = await prisma.profileHold.findMany({ where: { shiftSessionId: session.id } });
    expect(holds.every((h) => h.endedReason === 'END_SHIFT')).toBe(true);
    expect((await prisma.shiftSession.findUniqueOrThrow({ where: { id: session.id } })).endedReason).toBe('END_SHIFT');
    expect(await prisma.auditLog.count({ where: { actorId: rahat.id, action: 'SHIFT_END', entityId: session.id } })).toBe(1);
    expect(await prisma.workEvent.count({ where: { projectId, type: 'HOLD_ENDED' } })).toBe(1);
    expect((await request(app).get(api).set(auth(rahat.id))).body.data).toBeNull();
    // A second End shift is harmless.
    expect((await end(rahat)).body.data.ended).toBe(false);
  });

  it('a Lead can start a shift as a member, and logout ends it with LOGOUT', async () => {
    expect((await start(lead, [prof.cake, prof.oreo])).status).toBe(201);
    const session = await prisma.shiftSession.findFirstOrThrow({ where: { userId: lead.id, endedAt: null } });
    const out = await request(app).post('/api/v1/auth/logout').set('Authorization', token(lead.id)).send({});
    expect(out.status).toBe(200);
    const after = await prisma.shiftSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(after.endedReason).toBe('LOGOUT');
    const holds = await prisma.profileHold.findMany({ where: { shiftSessionId: session.id } });
    expect(holds).toHaveLength(2);
    expect(holds.every((h) => h.endedAt && h.endedReason === 'LOGOUT')).toBe(true);
    expect(await prisma.auditLog.count({ where: { actorId: lead.id, action: 'SHIFT_END', entityId: session.id } })).toBe(1);
  });
});
