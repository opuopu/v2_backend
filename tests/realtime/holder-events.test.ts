import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-282 / ADR 0060 §5: holder.changed for every hold change, ids only, to the new holder, the old holder, and the team's
// Leads and Managers; queued for the worker after the commit. Real database.
const { sent, direct } = vi.hoisted(() => ({ sent: [] as { name: string; data: any; openHolder?: string | null }[], direct: { calls: 0 } }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => {
    direct.calls += 1;
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (name: string, data: any) => {
    // Read the hold from outside the request's transaction: it shows only committed rows.
    let openHolder: string | null | undefined;
    if (data?.event?.type === 'holder.changed') {
      const { prisma } = await import('../../src/lib/prisma');
      openHolder = (await prisma.profileHold.findFirst({ where: { profileId: data.event.profileId, endedAt: null }, select: { userId: true } }))?.userId ?? null;
    }
    sent.push({ name, data, openHolder });
  },
}));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { issueChatToken } from '../../src/modules/Chat/chat.service';
import { dhakaMinutes } from '../../src/modules/Shift/shift.service';
import { nobodyHoldingAlerts } from '../../src/modules/Shift/shiftAuto.service';
import { autoEndSession, endOpenSession } from '../../src/modules/Shift/shiftSession.service';
import { projectEventPeople, type NoticeProject } from '../../src/modules/Work/work.notify';

const tag = randomUUID().slice(0, 8);
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret');
const auth = (id: string) => ({ Authorization: token(id) });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HE-${tag}-${name}`, fullName: `${name} ${tag}`, email: `he-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let nadia: U, rahat: U, lead: U, manager: U, leadB: U, memberB: U, opsLead: U, opsMember: U;
let teamA = '';
let opsTeam = '';
const units: string[] = [];
const shifts: string[] = [];
let shiftId = '';
const prof: Record<string, string> = {};
const projects: Record<string, string> = {};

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

const base = '/api/v1/shifts';
const start = (as: U, profileIds: string[]) => request(app).post(`${base}/session`).set(auth(as.id)).send({ shiftId, profileIds });
const releaseMine = (as: U, profileId: string) => request(app).delete(`${base}/session/holds/${profileId}`).set(auth(as.id));
const takeOver = (as: U, profileId: string) => request(app).post(`${base}/holds/${profileId}/take-over`).set(auth(as.id)).send({});
const leadRelease = (as: U, profileId: string) => request(app).post(`${base}/holds/${profileId}/release`).set(auth(as.id)).send({});
const give = (as: U, profileId: string, userId: string) => request(app).post(`${base}/holds/${profileId}/give`).set(auth(as.id)).send({ userId });
const temporary = (as: U, profileId: string, userId: string) => request(app).post(`${base}/holds/${profileId}/temporary`).set(auth(as.id)).send({ userId });
const endShift = (as: U) => request(app).post(`${base}/session/end`).set(auth(as.id)).send({});
const listIds = async (as: U): Promise<string[]> =>
  ((await request(app).get('/api/v1/work/projects?tab=WIP').set(auth(as.id))).body.data ?? []).map((p: { id: string }) => p.id);

const holdEvents = () => sent.filter((s) => s.data.event?.type === 'holder.changed');
const UUID = /^[0-9a-f-]{36}$/;

/** Exactly one holder.changed, queued for the worker after the commit, ids only, to the right people. */
const expectOne = (want: { profileId: string; oldHolderId: string | null; holderId: string | null }) => {
  const ev = holdEvents();
  expect(ev).toHaveLength(1);
  const { name, data, openHolder } = ev[0];
  expect(name).toBe('realtimeFanout');
  // The worker broadcasts; the request made no direct Centrifugo call.
  expect(direct.calls).toBe(0);
  // Published after the commit: a separate connection already sees the new holder.
  expect(openHolder).toBe(want.holderId);
  expect(Object.keys(data.event).sort()).toEqual(['holderId', 'oldHolderId', 'profileId', 'teamId', 'type']);
  expect(data.event).toEqual({ type: 'holder.changed', teamId: teamA, ...want });
  for (const v of Object.values(data.event).slice(1)) if (v !== null) expect(String(v)).toMatch(UUID);
  const to: string[] = data.userIds;
  for (const u of [want.oldHolderId, want.holderId]) if (u) expect(to).toContain(u);
  expect(to).toEqual(expect.arrayContaining([lead.id, manager.id]));
  for (const u of [leadB, memberB, opsLead, opsMember]) expect(to).not.toContain(u.id);
};

beforeAll(async () => {
  [nadia, rahat, lead, manager, leadB, memberB, opsLead, opsMember] = await Promise.all(
    ['Nadia', 'Rahat', 'Lead', 'Manager', 'LeadB', 'MemberB', 'OpsLead', 'OpsMember'].map((n) => mk(n)),
  );
  const salesDept = await dept('SALES');
  const salesLine = await unit(`HE sales line ${tag}`, 'SERVICE_LINE', salesDept);
  teamA = await unit(`HE sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`HE sales B ${tag}`, 'TEAM', salesLine);
  opsTeam = await unit(`HE ops team ${tag}`, 'TEAM', await unit(`HE ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION')));
  await prisma.membership.createMany({
    data: [
      { userId: nadia.id, unitId: teamA },
      { userId: rahat.id, unitId: teamA },
      { userId: lead.id, unitId: teamA, position: 'HEAD' as const },
      { userId: manager.id, unitId: salesDept, position: 'MANAGER' as const },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' as const },
      { userId: memberB.id, unitId: teamB },
      { userId: opsLead.id, unitId: opsTeam, position: 'HEAD' as const },
      { userId: opsMember.id, unitId: opsTeam },
    ],
  });
  for (const n of ['p1', 'p2', 'p3', 'p4', 'nobody']) {
    prof[n] = (await prisma.profile.create({ data: { name: `he_${tag}_${n}`, salesTeamId: teamA }, select: { id: true } })).id;
  }
  for (const n of ['p2', 'nobody']) {
    projects[n] = (
      await prisma.project.create({
        data: { profileId: prof[n], profileName: `he_${tag}_${n}`, clientUserId: `HE${tag}-${n}`, teamId: opsTeam, status: 'WIP', rowHash: 'x', lastSyncedAt: new Date(), workOpen: true },
        select: { id: true },
      })
    ).id;
  }
  shiftId = (await prisma.shift.create({ data: { name: `HE Evening ${tag}`, startTime: '18:00', endTime: '02:00' }, select: { id: true } })).id;
  shifts.push(shiftId);
  invalidateOrgTree();
});

beforeEach(() => {
  sent.length = 0;
  direct.calls = 0;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `HE-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = Object.values(projects);
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: Object.values(prof) } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: `nobody-holding:${prof.nobody}` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `he_${tag}_` } } });
  await prisma.shift.deleteMany({ where: { id: { in: shifts } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('holder.changed for each of the eight hold changes', () => {
  it('take (Start shift)', async () => {
    expect((await start(nadia, [prof.p1])).status).toBe(201);
    expectOne({ profileId: prof.p1, oldHolderId: null, holderId: nadia.id });
  });

  it('release (the member lets go)', async () => {
    expect((await releaseMine(nadia, prof.p1)).status).toBe(200);
    expectOne({ profileId: prof.p1, oldHolderId: nadia.id, holderId: null });
  });

  it('take over: both holders get it, and the old holder loses the profile’s project events and list rows', async () => {
    expect((await start(rahat, [prof.p2])).status).toBe(201);
    expect(await listIds(rahat)).toContain(projects.p2);
    sent.length = 0;
    expect((await takeOver(nadia, prof.p2)).status).toBe(200);
    expectOne({ profileId: prof.p2, oldHolderId: rahat.id, holderId: nadia.id });

    // Server check at fan-out: project events of p2 now reach Nadia, the Leads and Managers and the Ops Lead, never
    // Rahat. T-294: an Ops member with no order and no helper link on p2 gets none either.
    const p = { id: projects.p2, profileId: prof.p2, teamId: opsTeam, profile: { salesTeamId: teamA } } as NoticeProject;
    const people = await projectEventPeople(prisma, await getOrgTree(), p);
    expect(people).toEqual(expect.arrayContaining([nadia.id, lead.id, manager.id, opsLead.id]));
    for (const u of [rahat, leadB, memberB, opsMember]) expect(people).not.toContain(u.id);
    expect(await listIds(rahat)).not.toContain(projects.p2);
    expect(await listIds(nadia)).toContain(projects.p2);

    // The live connection names only the person's own channel; there is no project channel to subscribe to.
    const claims = jwt.decode(issueChatToken(rahat.id)) as { channels: string[] };
    expect(claims.channels).toEqual([`personal:${rahat.id}`]);
  });

  it('Lead release', async () => {
    expect((await leadRelease(lead, prof.p2)).status).toBe(200);
    expectOne({ profileId: prof.p2, oldHolderId: nadia.id, holderId: null });
  });

  it('Give to', async () => {
    expect((await give(lead, prof.p2, rahat.id)).status).toBe(200);
    expectOne({ profileId: prof.p2, oldHolderId: null, holderId: rahat.id });
  });

  it('Temporary access', async () => {
    expect((await temporary(lead, prof.p3, nadia.id)).status).toBe(200);
    expectOne({ profileId: prof.p3, oldHolderId: null, holderId: nadia.id });
  });

  it('End shift', async () => {
    expect((await endShift(nadia)).status).toBe(200);
    expectOne({ profileId: prof.p3, oldHolderId: nadia.id, holderId: null });
  });

  it('logout', async () => {
    expect(await endOpenSession(rahat.id, 'LOGOUT')).toBe(true);
    expectOne({ profileId: prof.p2, oldHolderId: rahat.id, holderId: null });
  });

  it('auto release', async () => {
    expect((await start(nadia, [prof.p4])).status).toBe(201);
    sent.length = 0;
    const session = await prisma.shiftSession.findFirstOrThrow({ where: { userId: nadia.id, endedAt: null }, select: { id: true, userId: true } });
    expect(await autoEndSession(session, new Date())).toBe(true);
    const ev = holdEvents();
    expect(ev).toHaveLength(1);
    expect(ev[0].data.event).toEqual({ type: 'holder.changed', profileId: prof.p4, teamId: teamA, oldHolderId: nadia.id, holderId: null });
    expect(ev[0].data.userIds).toEqual(expect.arrayContaining([nadia.id, lead.id, manager.id]));
    for (const u of [leadB, memberB, opsLead]) expect(ev[0].data.userIds).not.toContain(u.id);
  });
});

describe('Nobody holding alert', () => {
  it('goes out as sla.alert to the team Lead', async () => {
    const hhmm = (m: number) => `${String(Math.floor(((m + 1440) % 1440) / 60)).padStart(2, '0')}:${String((m + 1440) % 60).padStart(2, '0')}`;
    const now = new Date();
    const nowMin = dhakaMinutes(now);
    const running = (await prisma.shift.create({ data: { name: `HE Running ${tag}`, startTime: hhmm(nowMin - 60), endTime: hhmm(nowMin + 60) }, select: { id: true } })).id;
    shifts.push(running);
    expect(await nobodyHoldingAlerts(now, [teamA])).toBeGreaterThan(0);
    const alerts = sent.filter((s) => s.data.event?.notificationType === 'NOBODY_HOLDING' && s.data.event?.profileId === prof.nobody);
    expect(alerts.length).toBeGreaterThan(0);
    for (const a of alerts) {
      expect(a.data.event.type).toBe('sla.alert');
      expect(a.data.userIds).toContain(lead.id);
      expect(a.data.userIds).not.toContain(leadB.id);
    }
  });
});
