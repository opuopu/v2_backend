import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-277 / ADR 0060 §4-§5: Take over, Lead Release / Give to / Temporary access, allow list, Live profiles. Real database.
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
import { TAKE_OVER_LIMIT } from '../../src/modules/Shift/shiftHold.service';

const tag = randomUUID().slice(0, 8);
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret');
const auth = (id: string) => ({ Authorization: token(id) });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HA-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ha-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nadia: U, rahat: U, member: U, limited: U, offShift: U, racer1: U, racer2: U, rl: U, temp: U;
let lead: U, leadB: U, manager: U, admin: U, opsLead: U, viewer: U, memberB: U;
let teamA = '';
let teamB = '';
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

const base = '/api/v1/shifts';
const start = (as: U, profileIds: string[]) => request(app).post(`${base}/session`).set(auth(as.id)).send({ shiftId, profileIds });
const add = (as: U, profileId: string) => request(app).post(`${base}/session/holds`).set(auth(as.id)).send({ profileId });
const takeOver = (as: U, profileId: string) => request(app).post(`${base}/holds/${profileId}/take-over`).set(auth(as.id)).send({});
const release = (as: U, profileId: string) => request(app).post(`${base}/holds/${profileId}/release`).set(auth(as.id)).send({});
const give = (as: U, profileId: string, userId: string) => request(app).post(`${base}/holds/${profileId}/give`).set(auth(as.id)).send({ userId });
const tempAccess = (as: U, profileId: string, userId: string) =>
  request(app).post(`${base}/holds/${profileId}/temporary`).set(auth(as.id)).send({ userId });
const openHold = (profileId: string) => prisma.profileHold.findFirst({ where: { profileId, endedAt: null } });
const holdEvents = () => sent.filter((s) => s.data.event?.type === 'holder.changed');

beforeAll(async () => {
  [nadia, rahat, member, limited, offShift, racer1, racer2, rl, temp, lead, leadB, manager, opsLead, memberB] = await Promise.all(
    ['Nadia', 'Rahat', 'Member', 'Limited', 'Off', 'RacerOne', 'RacerTwo', 'Rl', 'Temp', 'Lead', 'LeadB', 'Manager', 'OpsLead', 'MemberB'].map((n) => mk(n)),
  );
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const salesDept = await dept('SALES');
  const salesLine = await unit(`HA sales line ${tag}`, 'SERVICE_LINE', salesDept);
  teamA = await unit(`HA sales A ${tag}`, 'TEAM', salesLine);
  teamB = await unit(`HA sales B ${tag}`, 'TEAM', salesLine);
  const opsLine = await unit(`HA ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  const opsTeam = await unit(`HA ops team ${tag}`, 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      ...[nadia, rahat, member, limited, offShift, racer1, racer2, rl, temp].map((u) => ({ userId: u.id, unitId: teamA })),
      { userId: lead.id, unitId: teamA, position: 'HEAD' as const },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' as const },
      { userId: memberB.id, unitId: teamB },
      { userId: manager.id, unitId: salesDept, position: 'MANAGER' as const },
      { userId: opsLead.id, unitId: opsTeam, position: 'HEAD' as const },
    ],
  });
  for (const n of ['byte', 'race', 'free', 'kiwi', 'rel1', 'rel2', 'rel3', 'give1', 'give2', 'give3', 'tmp1', 'tmp2', 'tmp3', 'allow']) {
    prof[n] = (await prisma.profile.create({ data: { name: `ha_${tag}_${n}`, salesTeamId: teamA }, select: { id: true } })).id;
  }
  prof.other = (await prisma.profile.create({ data: { name: `ha_${tag}_other`, salesTeamId: teamB }, select: { id: true } })).id;
  await prisma.profileAllow.create({ data: { userId: limited.id, profileId: prof.kiwi, addedById: lead.id } });
  shiftId = (await prisma.shift.create({ data: { name: `HA Evening ${tag}`, startTime: '18:00', endTime: '02:00' }, select: { id: true } })).id;
  projectId = (
    await prisma.project.create({
      data: { profileId: prof.byte, profileName: `ha_${tag}_byte`, clientUserId: `HA${tag}-1`, status: 'WIP', rowHash: 'x', lastSyncedAt: new Date(), workOpen: true },
      select: { id: true },
    })
  ).id;
  invalidateOrgTree();
  // On shift: Nadia holds byte, rel*, give1; Rahat holds free; racers and temp hold nothing yet; limited holds kiwi.
  expect((await start(nadia, [prof.byte, prof.rel1, prof.rel2, prof.rel3, prof.give1, prof.give2, prof.give3])).status).toBe(201);
  expect((await start(rahat, [prof.free])).status).toBe(201);
  expect((await start(limited, [prof.kiwi])).status).toBe(201);
  expect((await start(racer1, [prof.tmp3])).status).toBe(201);
  expect((await start(temp, [prof.allow])).status).toBe(201);
  await prisma.profileHold.updateMany({ where: { profileId: prof.allow, endedAt: null }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
  // racer2 starts later in the race test.
});

beforeEach(() => {
  sent.length = 0;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `HA-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.profileAllow.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ha_${tag}_` } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('take over', () => {
  it('moves the hold in one transaction, notifies the old holder and queues holder.changed', async () => {
    const old = await openHold(prof.byte);
    expect(old?.userId).toBe(nadia.id);
    const res = await takeOver(rahat, prof.byte);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe(`You now hold ha_${tag}_byte.`);
    const ended = await prisma.profileHold.findUniqueOrThrow({ where: { id: old!.id } });
    expect(ended).toMatchObject({ endedReason: 'TAKEN_OVER', endedById: rahat.id });
    expect(ended.endedAt).not.toBeNull();
    const now = await prisma.profileHold.findMany({ where: { profileId: prof.byte, endedAt: null } });
    expect(now).toHaveLength(1);
    expect(now[0].userId).toBe(rahat.id);
    expect(now[0].startedAt.getTime()).toBe(ended.endedAt!.getTime());
    expect(await prisma.auditLog.count({ where: { actorId: rahat.id, action: 'HOLD_TAKE_OVER', entityId: now[0].id } })).toBe(1);
    const n = await prisma.notification.findFirst({ where: { recipientId: nadia.id, type: 'HOLD_TAKEN_OVER' } });
    expect((n?.payload as any).text).toBe(`Rahat ${tag} took over ha_${tag}_byte. Your open tickets on it moved to them.`);
    const types = (await prisma.workEvent.findMany({ where: { projectId }, select: { type: true, meta: true } })).filter(
      (e) => (e.meta as any)?.reason === 'TAKEN_OVER' || (e.type === 'HOLD_STARTED' && (e.meta as any)?.userId === rahat.id),
    );
    expect(types.map((t) => t.type).sort()).toEqual(['HOLD_ENDED', 'HOLD_STARTED']);
    const ev = holdEvents();
    expect(ev).toHaveLength(1);
    expect(ev[0].data.userIds).toEqual(expect.arrayContaining([rahat.id, nadia.id, lead.id]));
    expect(ev[0].data.event).toEqual({ type: 'holder.changed', profileId: prof.byte, teamId: teamA, oldHolderId: nadia.id, holderId: rahat.id });
  });

  it('refuses when not on shift', async () => {
    const res = await takeOver(member, prof.byte);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('You are not on shift. Start a shift first.');
  });

  it('changeover: not on shift, passing shiftId opens the shift and takes the held profile at once', async () => {
    expect((await openHold(prof.free))?.userId).toBe(rahat.id);
    const res = await request(app).post(`${base}/holds/${prof.free}/take-over`).set(auth(member.id)).send({ shiftId });
    expect(res.status).toBe(200);
    const session = await prisma.shiftSession.findFirst({ where: { userId: member.id, endedAt: null } });
    expect(session?.shiftId).toBe(shiftId);
    const hold = await openHold(prof.free);
    expect(hold).toMatchObject({ userId: member.id, shiftSessionId: session!.id });
    expect(await prisma.auditLog.count({ where: { actorId: member.id, action: 'SHIFT_START', entityId: session!.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { recipientId: rahat.id, type: 'HOLD_TAKEN_OVER' } })).toBe(1);
    // Back as it was for the later tests: member off shift, Rahat holds free.
    await prisma.profileHold.updateMany({ where: { id: hold!.id }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    await prisma.shiftSession.update({ where: { id: session!.id }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    await prisma.profileHold.create({ data: { profileId: prof.free, userId: rahat.id, shiftId, shiftSessionId: (await prisma.shiftSession.findFirstOrThrow({ where: { userId: rahat.id, endedAt: null } })).id, startedAt: new Date() } });
  });

  it('changeover: an unknown or switched-off shift is refused and nothing changes', async () => {
    const res = await request(app).post(`${base}/holds/${prof.free}/take-over`).set(auth(member.id)).send({ shiftId: randomUUID() });
    expect(res.status).toBe(404);
    expect(await prisma.shiftSession.count({ where: { userId: member.id, endedAt: null } })).toBe(0);
    expect((await openHold(prof.free))?.userId).toBe(rahat.id);
  });

  it("refuses another team's profile", async () => {
    expect((await takeOver(racer1, prof.other)).status).toBe(403);
  });

  it('refuses a profile outside the allow list', async () => {
    const res = await takeOver(limited, prof.byte);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(`Your Lead has not given you ha_${tag}_byte. Ask your Lead.`);
  });

  it('refuses Ops and Viewer', async () => {
    expect((await takeOver(opsLead, prof.byte)).status).toBe(403);
    expect((await takeOver(viewer, prof.byte)).status).toBe(403);
  });

  it('two at once: one hold stays open', async () => {
    await prisma.shiftSession.create({ data: { userId: racer2.id, shiftId, startedAt: new Date(), plannedEndAt: new Date(Date.now() + 3600_000) } });
    const [a, b] = await Promise.all([takeOver(racer1, prof.byte), takeOver(racer2, prof.byte)]);
    expect([a.status, b.status].every((s) => s === 200 || s === 409)).toBe(true);
    expect([a.status, b.status]).toContain(200);
    expect(await prisma.profileHold.count({ where: { profileId: prof.byte, endedAt: null } })).toBe(1);
  });

  it('stops past the rate limit', async () => {
    for (let i = 0; i < TAKE_OVER_LIMIT.max; i++) expect((await takeOver(rl, prof.byte)).status).toBe(409);
    expect((await takeOver(rl, prof.byte)).status).toBe(429);
  });
});

describe('Lead release', () => {
  it('works for the Lead, the Sales Manager and Super Admin, and tells the old holder', async () => {
    for (const [who, p] of [
      [lead, prof.rel1],
      [manager, prof.rel2],
      [admin, prof.rel3],
    ] as const) {
      const old = await openHold(p);
      const res = await release(who, p);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ profileId: p, holder: null, openTickets: 0 });
      expect(await prisma.profileHold.findUniqueOrThrow({ where: { id: old!.id } })).toMatchObject({ endedReason: 'LEAD_RELEASE', endedById: who.id });
      expect(await prisma.auditLog.count({ where: { actorId: who.id, action: 'HOLD_RELEASE', entityId: old!.id } })).toBe(1);
    }
    expect(await prisma.notification.count({ where: { recipientId: nadia.id, type: 'HOLD_RELEASED' } })).toBe(3);
    expect(holdEvents()[0].data.userIds).toEqual(expect.arrayContaining([lead.id, nadia.id]));
  });

  it('refuses a member, a Lead of another team, Ops and Viewer', async () => {
    for (const who of [member, leadB, memberB, opsLead, viewer]) expect((await release(who, prof.give1)).status).toBe(403);
    expect((await openHold(prof.give1))?.userId).toBe(nadia.id);
  });

  it('says so when nobody holds it', async () => {
    expect((await release(lead, prof.rel1)).status).toBe(409);
  });
});

describe('Give to', () => {
  it('works for the Lead, the Sales Manager and Super Admin', async () => {
    for (const [who, p] of [
      [lead, prof.give1],
      [manager, prof.give2],
      [admin, prof.give3],
    ] as const) {
      const old = await openHold(p);
      const res = await give(who, p, rahat.id);
      expect(res.status).toBe(200);
      expect(res.body.data.holder).toMatchObject({ userId: rahat.id, isTemporary: false });
      expect(await prisma.profileHold.findUniqueOrThrow({ where: { id: old!.id } })).toMatchObject({ endedReason: 'LEAD_RELEASE', endedById: who.id });
      const h = await openHold(p);
      expect(h).toMatchObject({ userId: rahat.id, grantedById: who.id, isTemporary: false });
      expect(await prisma.auditLog.count({ where: { actorId: who.id, action: 'HOLD_GIVE', entityId: h!.id } })).toBe(1);
    }
    const given = await prisma.notification.findFirst({ where: { recipientId: rahat.id, type: 'HOLD_GIVEN' }, orderBy: { createdAt: 'asc' } });
    expect((given?.payload as any).text).toBe(`Lead ${tag} gave you ha_${tag}_give1`);
    expect(holdEvents().at(-1)!.data.userIds).toEqual(expect.arrayContaining([admin.id, rahat.id, nadia.id, lead.id]));
  });

  it('refuses a member, a Lead of another team, Ops and Viewer', async () => {
    for (const who of [member, leadB, opsLead, viewer]) expect((await give(who, prof.free, racer1.id)).status).toBe(403);
    expect((await openHold(prof.free))?.userId).toBe(rahat.id);
  });

  it('refuses a member who is off shift with a plain message', async () => {
    const res = await give(lead, prof.free, offShift.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`Off ${tag} is not on shift. They need to start a shift first.`);
  });

  it('refuses a person outside the team', async () => {
    expect((await give(lead, prof.free, memberB.id)).status).toBe(403);
  });
});

describe('Temporary access', () => {
  it('ignores the allow list and ends with the member’s shift', async () => {
    const res = await tempAccess(lead, prof.tmp1, limited.id);
    expect(res.status).toBe(200);
    const h = await openHold(prof.tmp1);
    expect(h).toMatchObject({ userId: limited.id, isTemporary: true, grantedById: lead.id });
    expect(await prisma.auditLog.count({ where: { actorId: lead.id, action: 'TEMP_ACCESS', entityId: h!.id } })).toBe(1);
    const n = await prisma.notification.findFirst({ where: { recipientId: limited.id, type: 'HOLD_TEMP_ACCESS' } });
    expect((n?.payload as any).text).toBe(`Lead ${tag} gave you ha_${tag}_tmp1 until the end of this shift`);
    // Still limited for its own taking.
    expect((await add(limited, prof.tmp2)).status).toBe(403);
    expect((await request(app).post(`${base}/session/end`).set(auth(limited.id)).send({})).status).toBe(200);
    expect(await prisma.profileHold.findUniqueOrThrow({ where: { id: h!.id } })).toMatchObject({ endedReason: 'END_SHIFT' });
  });

  it('works for the Sales Manager and Super Admin', async () => {
    expect((await tempAccess(manager, prof.tmp2, temp.id)).status).toBe(200);
    await prisma.profileHold.updateMany({ where: { profileId: prof.tmp2, endedAt: null }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    expect((await tempAccess(admin, prof.tmp2, temp.id)).status).toBe(200);
  });

  it('refuses a member, a Lead of another team, Ops and Viewer, and a held profile', async () => {
    for (const who of [member, leadB, opsLead, viewer]) expect((await tempAccess(who, prof.allow, temp.id)).status).toBe(403);
    expect((await tempAccess(lead, prof.tmp3, temp.id)).status).toBe(409);
    expect((await tempAccess(lead, prof.allow, offShift.id)).status).toBe(409);
  });
});

describe('allow list', () => {
  it('Lead adds and removes; the list is enforced on add', async () => {
    const url = `${base}/allows/${temp.id}`;
    const added = await request(app).post(url).set(auth(lead.id)).send({ profileId: prof.kiwi });
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ limited: true, profiles: [{ profileId: prof.kiwi }] });
    expect(await prisma.auditLog.count({ where: { actorId: lead.id, entity: 'PROFILE_ALLOW', action: 'CREATE' } })).toBe(1);
    expect((await request(app).post(url).set(auth(lead.id)).send({ profileId: prof.kiwi })).status).toBe(409);
    const refused = await add(temp, prof.allow);
    expect(refused.status).toBe(403);
    expect(refused.body.message).toBe(`Your Lead has not given you ha_${tag}_allow. Ask your Lead.`);
    const removed = await request(app).delete(`${url}/${prof.kiwi}`).set(auth(lead.id));
    expect(removed.status).toBe(200);
    expect(removed.body.data.limited).toBe(false);
    expect(await prisma.auditLog.count({ where: { actorId: lead.id, entity: 'PROFILE_ALLOW', action: 'DELETE' } })).toBe(1);
    expect((await add(temp, prof.allow)).status).toBe(200);
  });

  it('refuses a member, a Lead of another team, Ops and Viewer', async () => {
    for (const who of [member, leadB, opsLead, viewer]) {
      expect((await request(app).get(`${base}/allows/${temp.id}`).set(auth(who.id))).status).toBe(403);
      expect((await request(app).post(`${base}/allows/${temp.id}`).set(auth(who.id)).send({ profileId: prof.kiwi })).status).toBe(403);
    }
    expect((await request(app).post(`${base}/allows/${memberB.id}`).set(auth(lead.id)).send({ profileId: prof.kiwi })).status).toBe(403);
    expect((await request(app).get(`${base}/allows/${temp.id}`).set(auth(manager.id))).status).toBe(200);
  });
});

describe('Live profiles', () => {
  it("shows only the caller's teams", async () => {
    const res = await request(app).get(`${base}/live`).set(auth(lead.id));
    expect(res.status).toBe(200);
    const ids = res.body.data.profiles.map((p: { profileId: string }) => p.profileId);
    expect(ids).toContain(prof.byte);
    expect(ids).not.toContain(prof.other);
    const free = res.body.data.profiles.find((p: { profileId: string }) => p.profileId === prof.free);
    expect(free).toMatchObject({ holder: { userId: rahat.id }, openTickets: 0 });
    expect(free.since).toBeTruthy();
    expect(res.body.data.teams[0].members.find((m: { userId: string }) => m.userId === offShift.id)).toMatchObject({ onShift: false });
    const b = await request(app).get(`${base}/live`).set(auth(leadB.id));
    expect(b.body.data.profiles.map((p: { profileId: string }) => p.profileId)).toEqual([prof.other]);
    expect((await request(app).get(`${base}/live?teamId=${teamB}`).set(auth(lead.id))).status).toBe(403);
    const m = await request(app).get(`${base}/live?teamId=${teamB}`).set(auth(manager.id));
    expect(m.status).toBe(200);
  });

  // ADR 0067: every Sales team member reads the board of their own team; actions keep their own rules.
  type Row = { profileId: string; holder: { userId: string } | null; can: { take: boolean; release: boolean; give: boolean; temporary: boolean } };
  const board = async (who: U) => {
    const res = await request(app).get(`${base}/live`).set(auth(who.id));
    expect(res.status).toBe(200);
    return res.body.data as { viewer: { userId: string; canHold: boolean; onShift: boolean }; teams: { teamId: string; name: string; leads: boolean; members: any[] }[]; profiles: Row[] };
  };

  it('a Sales member reads the whole board of their own team, and no other team', async () => {
    const b = await board(member);
    expect(b.viewer).toEqual({ userId: member.id, canHold: true, onShift: false });
    expect(b.teams.map((t) => t.teamId)).toEqual([teamA]);
    expect(b.teams[0]).toMatchObject({ name: `HA sales A ${tag}`, leads: false });
    const ids = b.profiles.map((p) => p.profileId);
    expect(ids).toContain(prof.byte);
    expect(ids).toContain(prof.free);
    expect(ids).not.toContain(prof.other);
    // Held and free profiles are both listed, with who holds them.
    expect(b.profiles.some((p) => p.holder)).toBe(true);
    expect(b.profiles.some((p) => !p.holder)).toBe(true);
    const nadiaRow = b.teams[0].members.find((m) => m.userId === nadia.id);
    expect(nadiaRow).toMatchObject({ onShift: true, position: 'MEMBER', shift: { name: `HA Evening ${tag}` } });
    expect(b.teams[0].members.find((m) => m.userId === offShift.id)).toMatchObject({ onShift: false, shift: null });
    expect((await request(app).get(`${base}/live?teamId=${teamB}`).set(auth(member.id))).status).toBe(403);
    expect((await request(app).get(`${base}/live?teamId=${teamA}`).set(auth(member.id))).status).toBe(200);
    const other = await board(memberB);
    expect(other.profiles.map((p) => p.profileId)).toEqual([prof.other]);
  });

  it('a member gets no Lead action: the flags say no and the routes still refuse', async () => {
    const b = await board(member);
    // Off shift: nothing to take either.
    for (const p of b.profiles) expect(p.can).toEqual({ take: false, release: false, give: false, temporary: false });
    const held = b.profiles.find((p) => p.holder && p.holder.userId !== member.id)!;
    const free = b.profiles.find((p) => !p.holder)!;
    const before = await openHold(held.profileId);
    expect((await release(member, held.profileId)).status).toBe(403);
    expect((await give(member, held.profileId, rahat.id)).status).toBe(403);
    expect((await give(member, free.profileId, rahat.id)).status).toBe(403);
    expect((await tempAccess(member, free.profileId, rahat.id)).status).toBe(403);
    expect((await takeOver(member, held.profileId)).status).toBe(409);
    expect((await openHold(held.profileId))?.id).toBe(before?.id);
    expect(await openHold(free.profileId)).toBeNull();
  });

  it('a member on shift may take, and release only their own profile', async () => {
    const b = await board(rahat);
    expect(b.viewer).toMatchObject({ canHold: true, onShift: true });
    const mine = b.profiles.filter((p) => p.holder?.userId === rahat.id);
    const others = b.profiles.filter((p) => p.holder?.userId !== rahat.id);
    expect(mine.length).toBeGreaterThan(0);
    for (const p of mine) expect(p.can).toEqual({ take: false, release: true, give: false, temporary: false });
    for (const p of others) expect(p.can).toEqual({ take: true, release: false, give: false, temporary: false });
    // The allow list counts: a limited member may take only the listed profiles.
    const allowed = new Set((await prisma.profileAllow.findMany({ where: { userId: limited.id }, select: { profileId: true } })).map((a) => a.profileId));
    expect(allowed.size).toBeGreaterThan(0);
    const l = await board(limited);
    for (const p of l.profiles) expect(p.can.take).toBe(l.viewer.onShift && allowed.has(p.profileId) && p.holder?.userId !== limited.id);
    expect(l.profiles.filter((p) => !allowed.has(p.profileId)).length).toBeGreaterThan(0);
  });

  it('a Lead keeps Release, Give to and Temporary access on their own team only', async () => {
    const b = await board(lead);
    expect(b.teams.map((t) => t.leads)).toEqual([true]);
    for (const p of b.profiles) expect(p.can).toMatchObject({ give: true, temporary: !p.holder, release: !!p.holder });
    const m = await board(manager);
    expect(m.viewer.canHold).toBe(false);
    expect(m.profiles.find((p) => p.profileId === prof.other)?.can).toMatchObject({ give: true, take: false });
  });

  it('still refuses Ops and Viewer', async () => {
    for (const who of [opsLead, viewer]) expect((await request(app).get(`${base}/live`).set(auth(who.id))).status).toBe(403);
    for (const who of [opsLead, viewer]) expect((await request(app).get(`${base}/live?teamId=${teamA}`).set(auth(who.id))).status).toBe(403);
  });
});
