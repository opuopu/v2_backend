import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-331 / ADR 0069 §4 and the client change of 2026-12-10: what a Sales member reads on GET /shifts/live, and Start
// with profiles. Security tests on a real database.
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

const tag = randomUUID().slice(0, 8);
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret');
const auth = (id: string) => ({ Authorization: token(id) });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MS-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ms-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let mem: U, holder: U, starter: U, bare: U, lead: U, memB: U, viewer: U, opsUser: U;
let teamA = '';
let teamB = '';
const units: string[] = [];
let shiftId = '';
const prof: Record<string, string> = {};
const pname = (n: string) => `ms_${tag}_${n}`;
const CLIENT = `MSClient${tag}`;
const PROJECT_NAME = `MS secret project ${tag}`;
const THREAD_TEXT = `MS private thread text ${tag}`;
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
const live = (as: U) => request(app).get(`${base}/live`).set(auth(as.id));
const startWith = (as: U, profileIds: string[]) => request(app).post(`${base}/session/start-with-profiles`).set(auth(as.id)).send({ shiftId, profileIds });
const openHold = (profileId: string) => prisma.profileHold.findFirst({ where: { profileId, endedAt: null } });
type Row = { profileId: string; name: string; holder: { userId: string; name: string } | null; can: { take: boolean; release: boolean; give: boolean; temporary: boolean } };

beforeAll(async () => {
  [mem, holder, starter, bare, lead, memB, opsUser] = await Promise.all(['Mem', 'Holder', 'Starter', 'Bare', 'Lead', 'MemB', 'Ops'].map((n) => mk(n)));
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const salesLine = await unit(`MS sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  teamA = await unit(`MS sales A ${tag}`, 'TEAM', salesLine);
  teamB = await unit(`MS sales B ${tag}`, 'TEAM', salesLine);
  const opsTeam = await unit(`MS ops team ${tag}`, 'TEAM', await unit(`MS ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION')));
  await prisma.membership.createMany({
    data: [
      ...[mem, holder, starter, bare].map((u) => ({ userId: u.id, unitId: teamA })),
      { userId: lead.id, unitId: teamA, position: 'HEAD' as const },
      { userId: memB.id, unitId: teamB },
      { userId: opsUser.id, unitId: opsTeam },
    ],
  });
  for (const n of ['free', 'held', 'secret', 'sfree', 'sheld', 'snot']) {
    prof[n] = (await prisma.profile.create({ data: { name: pname(n), salesTeamId: teamA }, select: { id: true } })).id;
  }
  prof.other = (await prisma.profile.create({ data: { name: pname('other'), salesTeamId: teamB }, select: { id: true } })).id;
  await prisma.profileAllow.createMany({
    data: [
      { userId: mem.id, profileId: prof.free, addedById: lead.id },
      { userId: mem.id, profileId: prof.held, addedById: lead.id },
      { userId: starter.id, profileId: prof.sfree, addedById: lead.id },
      { userId: starter.id, profileId: prof.sheld, addedById: lead.id },
    ],
  });
  shiftId = (await prisma.shift.create({ data: { name: `MS Evening ${tag}`, startTime: '18:00', endTime: '02:00' }, select: { id: true } })).id;
  projectId = (
    await prisma.project.create({
      data: { profileId: prof.held, profileName: pname('held'), name: PROJECT_NAME, clientUserId: CLIENT, status: 'WIP', rowHash: 'x', lastSyncedAt: new Date(), workOpen: true },
      select: { id: true },
    })
  ).id;
  await prisma.workItem.create({ data: { projectId, kind: 'CLIENT_MESSAGE', fromSide: 'SALES', body: THREAD_TEXT, status: 'NEW', createdById: holder.id } });
  invalidateOrgTree();
  // Holder holds `held` and `sheld`.
  expect((await request(app).post(`${base}/session`).set(auth(holder.id)).send({ shiftId, profileIds: [prof.held, prof.sheld] })).status).toBe(201);
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MS-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.workItem.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.aiResult.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.aiCall.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.profileAllow.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ms_${tag}_` } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

// Client change 2026-12-10: every Sales member reads the whole team board (names, holders, counts), but never the
// thread or client data of a profile they do not hold, and cannot open its project.
describe('GET /shifts/live for a Sales member: team board without private data', () => {
  it('lists the team profiles with holders and counts, but no client name or thread text', async () => {
    const res = await live(mem);
    expect(res.status).toBe(200);
    const rows = res.body.data.profiles as (Row & { openProjects: number })[];
    const ids = rows.map((p) => p.profileId);
    for (const id of [prof.free, prof.held, prof.secret]) expect(ids).toContain(id);
    expect(ids).not.toContain(prof.other);
    const held = rows.find((p) => p.profileId === prof.held)!;
    expect(held.holder).toMatchObject({ userId: holder.id, name: `Holder ${tag}` });
    expect(typeof held.openProjects).toBe('number');
    const text = JSON.stringify(res.body.data);
    for (const secret of [CLIENT, PROJECT_NAME, THREAD_TEXT, projectId]) expect(text).not.toContain(secret);
  });

  // T-334 / ADR 0071 §6: enforced; every route group is covered in tests/access/held-only.test.ts.
  it('cannot open the project or thread of a profile they do not hold (403)', async () => {
    const res = await request(app).get(`/api/v1/work/projects/${projectId}?peek=1`).set(auth(mem.id));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PROFILE_NOT_HELD');
    expect(JSON.stringify(res.body)).not.toContain(THREAD_TEXT);
  });

  it("refuses another team's teamId, Ops and Viewer", async () => {
    expect((await request(app).get(`${base}/live?teamId=${teamB}`).set(auth(mem.id))).status).toBe(403);
    expect((await live(opsUser)).status).toBe(403);
    expect((await live(viewer)).status).toBe(403);
  });
});

describe('POST /shifts/session/start-with-profiles', () => {
  it('starts the shift, takes a free profile, takes over a held one, and reports the refused ones', async () => {
    const before = await openHold(prof.sheld);
    const res = await startWith(starter, [prof.sfree, prof.sheld, prof.snot, prof.other]);
    expect(res.status).toBe(201);
    const d = res.body.data;
    expect(d.holds.map((h: { profileId: string }) => h.profileId).sort()).toEqual([prof.sfree, prof.sheld].sort());
    expect(d.taken.map((t: { profileId: string }) => t.profileId).sort()).toEqual([prof.sfree, prof.sheld].sort());
    expect(d.failed).toHaveLength(2);
    const snot = d.failed.find((f: { profileId: string }) => f.profileId === prof.snot);
    expect(snot.name).toBe(pname('snot'));
    expect(snot.message).toContain(pname('snot'));
    // Another team's profile is refused without its name.
    const other = d.failed.find((f: { profileId: string }) => f.profileId === prof.other);
    expect(other.name).toBeNull();
    expect(JSON.stringify(d.failed)).not.toContain(pname('other'));
    expect(await openHold(prof.other)).toBeNull();
    expect(await openHold(prof.snot)).toBeNull();
    // The old holder's hold ended as a take over.
    const ended = await prisma.profileHold.findUnique({ where: { id: before!.id } });
    expect(ended).toMatchObject({ endedReason: 'TAKEN_OVER', endedById: starter.id });
    expect(await prisma.shiftSession.count({ where: { userId: starter.id, endedAt: null } })).toBe(1);
  });

  it('refuses a second start while on shift', async () => {
    expect((await startWith(starter, [])).status).toBe(409);
  });

  it('starts the shift with nothing ticked', async () => {
    const res = await startWith(bare, []);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ holds: [], taken: [], failed: [] });
    expect(res.body.data.handoverText).toBeTypeOf('string');
  });

  it('refuses Ops, Viewer and a bad shift', async () => {
    expect((await startWith(opsUser, [])).status).toBe(403);
    expect((await startWith(viewer, [])).status).toBe(403);
    const bad = await request(app).post(`${base}/session/start-with-profiles`).set(auth(mem.id)).send({ shiftId: randomUUID(), profileIds: [] });
    expect(bad.status).toBe(404);
    expect(await prisma.shiftSession.count({ where: { userId: mem.id, endedAt: null } })).toBe(0);
  });
});
