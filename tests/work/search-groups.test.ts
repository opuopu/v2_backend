import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-280 / ADR 0060 §3.2: search groups (My projects, Closed, From KAM), paging, held-by on open, and Ask Sales to
// add. T-334 / ADR 0071 §6 removed My team: a Sales member finds only projects of profiles they hold now. Real
// database; the KAM sheet is never read.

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
import { linkOpsMembers } from '../helpers/opsLink';
import { kamSheet } from '../../src/modules/Work/work.kamImport';
import { ASK_LIMIT, PROFILE_UNKNOWN } from '../../src/modules/Work/work.search';
import { projectKeyOf } from '../../src/modules/Sync/project.name';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `SG-${tag}-${name}`, fullName: `${name} ${tag}`, email: `sg-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nadia: U, rahat: U, lead: U, leadB: U, memberB: U, opsMember: U, opsLead: U, viewer: U;
const units: string[] = [];
const shifts: string[] = [];
const prof: Record<string, string> = {};
const pid: Record<string, string> = {};
let sourceId = '';
const readTab = vi.fn(async () => {
  throw new Error('the sheet must not be read');
});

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
const pname = (n: string) => `sg_${tag}_${n}`;
const project = async (p: string, client: string, opts: { open?: boolean; teamId?: string | null; name?: string } = {}) =>
  (
    await prisma.project.create({
      data: {
        profileId: prof[p],
        profileName: pname(p),
        clientUserId: client,
        projectKey: projectKeyOf(client, pname(p)),
        name: opts.name ?? `${client} | ${pname(p)}`,
        status: 'WIP',
        rowHash: 'x',
        lastSyncedAt: new Date(),
        workOpen: opts.open ?? true,
        teamId: opts.teamId === undefined ? null : opts.teamId,
      },
      select: { id: true },
    })
  ).id;

const search = (as: U, q: string, extra: Record<string, string> = {}) =>
  request(app).get('/api/v1/work/search/groups').query({ q, ...extra }).set(auth(as.id));
type Group = { key: string; rows: { id?: string; clientName?: string; clientUserId?: string; heldBy?: { name: string } | null }[]; nextCursor: string | null; hasMore: boolean };
const groupsOf = async (as: U, q: string): Promise<Record<string, Group>> => {
  const res = await search(as, q);
  expect(res.status).toBe(200);
  return Object.fromEntries((res.body.data.groups as Group[]).map((g) => [g.key, g]));
};
const ids = (g: Group | undefined) => (g?.rows ?? []).map((r) => r.id);
const ask = (as: U, body: Record<string, unknown>) => request(app).post('/api/v1/work/search/ask-sales').set(auth(as.id)).send(body);
const T = `SG${tag}`;

beforeAll(async () => {
  [nadia, rahat, lead, leadB, memberB, opsMember, opsLead] = await Promise.all(['Nadia', 'Rahat', 'Lead', 'LeadB', 'MemberB', 'OpsMember', 'OpsLead'].map((n) => mk(n)));
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const salesLine = await unit(`SG sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit(`SG sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`SG sales B ${tag}`, 'TEAM', salesLine);
  const opsTeam = await unit(`SG ops team ${tag}`, 'TEAM', await unit(`SG ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION')));
  await prisma.membership.createMany({
    data: [
      { userId: nadia.id, unitId: teamA },
      { userId: rahat.id, unitId: teamA },
      { userId: lead.id, unitId: teamA, position: 'HEAD' as const },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' as const },
      { userId: memberB.id, unitId: teamB },
      { userId: opsMember.id, unitId: opsTeam },
      { userId: opsLead.id, unitId: opsTeam, position: 'HEAD' as const },
    ],
  });
  for (const [n, team] of [['a1', teamA], ['a2', teamA], ['a3', teamA], ['b', teamB]] as const) {
    prof[n] = (await prisma.profile.create({ data: { name: pname(n), salesTeamId: team }, select: { id: true } })).id;
  }
  pid.alpha = await project('a1', `${T}-alpha`, { teamId: opsTeam, name: `Zed${tag} special` });
  pid.beta = await project('a2', `${T}-beta`, { teamId: opsTeam });
  pid.gamma = await project('a1', `${T}-gamma`, { teamId: opsTeam, open: false });
  pid.free = await project('a3', `${T}-free`, { teamId: opsTeam });
  pid.bravo = await project('b', `${T}-bravo`, { teamId: opsTeam });
  pid.bravoClosed = await project('b', `${T}-bravo2`, { teamId: opsTeam, open: false });
  for (let i = 0; i < 25; i++) await project('a2', `SGP${tag}-${String(i).padStart(2, '0')}`);
  await prisma.order.create({ data: { projectId: pid.alpha, orderKey: `ORD${tag}X`, orderNumber: `ORD${tag}X`, kamStatus: 'WIP' } });

  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `sg ${tag}`, createdById: lead.id },
      select: { id: true },
    })
  ).id;
  const kam = (row: number, client: string, profile: string, orderKey: string) => ({
    sourceId,
    sheetRow: row,
    orderKey,
    clientUserId: client,
    profileName: profile,
    projectKey: projectKeyOf(client, profile),
    values: {},
    fingerprint: `f${row}`,
    lastSeenAt: new Date(),
  });
  await prisma.kamRow.createMany({
    data: [
      kam(2, `${T}-kilo`, pname('a1'), `KO${tag}1`),
      kam(3, `${T}-kilo`, pname('a1'), `KO${tag}2`),
      kam(4, `${T}-kb`, pname('b'), `KO${tag}3`),
      kam(5, `${T}-alpha`, pname('a1'), `KO${tag}4`), // already a portal project
      kam(6, `${T}-ghost`, `sg_${tag}_unknown`, `KO${tag}5`), // profile not in the portal
    ],
  });
  vi.spyOn(kamSheet, 'currentSource').mockResolvedValue({ id: sourceId, spreadsheetId: 'x', tabName: `sg ${tag}` });
  vi.spyOn(kamSheet, 'readTab').mockImplementation(readTab);

  shifts.push(await holdProfile(prisma as never, nadia.id, prof.a1));
  shifts.push(await holdProfile(prisma as never, rahat.id, prof.a2));
  shifts.push(await holdProfile(prisma as never, memberB.id, prof.b));
  invalidateOrgTree();
  await linkOpsMembers(prisma as never, { profileName: { startsWith: `sg_${tag}_` } }, [opsMember.id]);
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `SG-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = (await prisma.project.findMany({ where: { profileName: { startsWith: `sg_${tag}_` } }, select: { id: true } })).map((p) => p.id);
  await prisma.workProjectRead.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await dropHolds(prisma as never, userIds, shifts);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `sg_${tag}_` } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('search groups by role', () => {
  it('Sales member holding: own projects in My projects and Closed; a teammate’s profile is in no group (T-334)', async () => {
    const g = await groupsOf(nadia, T);
    expect(Object.keys(g)).toEqual(['mine', 'closed', 'kam']);
    expect(ids(g.mine)).toEqual([pid.alpha]);
    expect(ids(g.closed)).toEqual([pid.gamma]);
    const all = Object.values(g).flatMap((x) => ids(x));
    expect(all).not.toContain(pid.beta);
    expect(all).not.toContain(pid.free);
  });

  it('Rahat does not find Nadia’s client', async () => {
    const g = await groupsOf(rahat, `${T}-alpha`);
    expect(Object.values(g).flatMap((x) => ids(x))).not.toContain(pid.alpha);
  });

  it('Sales member holding nothing: finds no team project', async () => {
    await prisma.profileHold.updateMany({ where: { userId: rahat.id, endedAt: null }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    try {
      const g = await groupsOf(rahat, T);
      // From KAM rows carry no project id; no portal project is found.
      expect(Object.values(g).flatMap((x) => ids(x)).filter(Boolean)).toEqual([]);
    } finally {
      await prisma.profileHold.updateMany({ where: { userId: rahat.id, profileId: prof.a2 }, data: { endedAt: null, endedReason: null } });
    }
  });

  it('Sales Lead: every team project in My projects, no My team', async () => {
    const g = await groupsOf(lead, T);
    expect(ids(g.mine).sort()).toEqual([pid.alpha, pid.beta, pid.free].sort());
    expect(g.team).toBeUndefined();
    expect(ids(g.closed)).toEqual([pid.gamma]);
    expect(g.kam).toBeDefined();
  });

  it('Ops member and Ops Lead: today’s view, no My team and no From KAM', async () => {
    for (const u of [opsMember, opsLead]) {
      const g = await groupsOf(u, T);
      expect(Object.keys(g)).toEqual(['mine', 'closed']);
      expect(ids(g.mine).sort()).toEqual([pid.alpha, pid.beta, pid.free, pid.bravo].sort());
      expect(ids(g.closed).sort()).toEqual([pid.gamma, pid.bravoClosed].sort());
    }
  });

  it('Viewer: read-only view of everything, no My team and no From KAM', async () => {
    const g = await groupsOf(viewer, T);
    expect(Object.keys(g)).toEqual(['mine', 'closed']);
    expect(ids(g.mine)).toEqual(expect.arrayContaining([pid.alpha, pid.bravo]));
  });

  it('another Sales team’s project is in no group for any Sales role', async () => {
    for (const u of [nadia, rahat, lead]) {
      const g = await groupsOf(u, T);
      const all = Object.values(g).flatMap((x) => ids(x));
      expect(all).not.toContain(pid.bravo);
      expect(all).not.toContain(pid.bravoClosed);
    }
    const b = await groupsOf(memberB, T);
    expect(ids(b.mine)).toEqual([pid.bravo]);
    expect(b.team).toBeUndefined();
    expect(Object.values(b).flatMap((x) => ids(x))).not.toContain(pid.alpha);
  });
});

describe('search fields', () => {
  it('matches Client User ID, project name, profile and Order ID', async () => {
    expect(ids((await groupsOf(nadia, `${T}-alpha`)).mine)).toEqual([pid.alpha]);
    expect(ids((await groupsOf(nadia, `Zed${tag}`)).mine)).toEqual([pid.alpha]);
    const byProfile = await groupsOf(nadia, pname('a1'));
    expect(ids(byProfile.mine)).toEqual([pid.alpha]);
    expect(ids(byProfile.closed)).toEqual([pid.gamma]);
    expect(ids((await groupsOf(nadia, `ord${tag}x`)).mine)).toEqual([pid.alpha]);
  });
});

describe('paging', () => {
  it('20 per group, then "Show more" loads only that group', async () => {
    const g = await groupsOf(rahat, `SGP${tag}`);
    expect(g.mine.rows).toHaveLength(20);
    expect(g.mine.hasMore).toBe(true);
    const more = await search(rahat, `SGP${tag}`, { group: 'mine', cursor: g.mine.nextCursor as string });
    expect(more.status).toBe(200);
    const groups = more.body.data.groups as Group[];
    expect(groups.map((x) => x.key)).toEqual(['mine']);
    expect(groups[0].rows).toHaveLength(5);
    expect(groups[0].hasMore).toBe(false);
    expect(new Set([...ids(g.mine), ...ids(groups[0])]).size).toBe(25);
  });
});

describe('From KAM', () => {
  it('Sales sees mirror rows not in the portal, own team’s profiles only, without reading the sheet', async () => {
    const g = await groupsOf(nadia, T);
    expect(g.kam.rows.map((r) => r.clientUserId)).toEqual([`${T}-kilo`]);
    expect((g.kam.rows[0] as { orderNumbers: string[] }).orderNumbers.sort()).toEqual([`KO${tag}1`, `KO${tag}2`]);
    expect((g.kam.rows[0] as { profileId: string }).profileId).toBe(prof.a1);
    const b = await groupsOf(memberB, T);
    expect(b.kam.rows.map((r) => r.clientUserId)).toEqual([`${T}-kb`]);
    const byOrder = await groupsOf(lead, `KO${tag}2`);
    expect(byOrder.kam.rows.map((r) => r.clientUserId)).toEqual([`${T}-kilo`]);
    expect(readTab).not.toHaveBeenCalled();
  });

  it('ADR 0102: a member who does not hold the profile gets a count with no name, and cannot spell the name out', async () => {
    type Kam = Group & { notHeld: number; notHeldText: string | null };
    const kamOf = async (as: U, q: string) => (await groupsOf(as, q)).kam as Kam;
    const g = await kamOf(rahat, T);
    expect(g).toMatchObject({ rows: [], notHeld: 1, notHeldText: 'This client is on a profile you do not hold' });
    expect(JSON.stringify(g)).not.toContain(pname('a1'));
    expect((await kamOf(rahat, `KO${tag}2`)).notHeld).toBe(1);
    expect(await kamOf(rahat, pname('a1'))).toMatchObject({ rows: [], notHeld: 0, notHeldText: null });
    // The holder and the Leader are missing nothing.
    for (const u of [nadia, lead]) expect(await kamOf(u, T)).toMatchObject({ notHeld: 0, notHeldText: null });
  });

  it('is refused to Ops even when asked for directly', async () => {
    const res = await search(opsMember, T, { group: 'kam' });
    expect(res.status).toBe(200);
    expect(res.body.data.groups).toEqual([]);
  });
});

describe('held-by on project open', () => {
  it('gives the holder their line; a teammate gets 403 with no name (ADR 0102); the Lead opens as before', async () => {
    const mine = await request(app).get(`/api/v1/work/projects/${pid.alpha}`).query({ peek: 1 }).set(auth(nadia.id));
    expect(mine.status).toBe(200);
    expect(mine.body.data.holding).toMatchObject({ profileId: prof.a1, holder: { id: nadia.id, name: `Nadia ${tag}` }, youHold: true, canTakeOver: false });
    const r = await request(app).get(`/api/v1/work/projects/${pid.alpha}`).query({ peek: 1 }).set(auth(rahat.id));
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'PROFILE_NOT_HELD', message: 'This client is on a profile you do not hold. Find the profile in My shift to take it.' });
    expect(JSON.stringify(r.body)).not.toContain(tag);
    const free = await request(app).get(`/api/v1/work/projects/${pid.free}`).query({ peek: 1 }).set(auth(rahat.id));
    expect(free.status).toBe(403);
    expect(free.body).toEqual(r.body); // nothing tells free from held
    const asLead = await request(app).get(`/api/v1/work/projects/${pid.alpha}`).query({ peek: 1 }).set(auth(lead.id));
    expect(asLead.body.data.holding).toMatchObject({ canTakeOver: false, canTakeProfile: false });
  });
});

describe('Ask Sales to add', () => {
  it('notifies only the Sales Lead of the profile’s team and writes an audit row', async () => {
    const res = await ask(opsMember, { clientUserId: `${T}-newclient`, profileId: prof.b });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('The Sales Lead has been asked to add it.');
    const rows = await prisma.notification.findMany({ where: { type: 'ASK_SALES_TO_ADD', recipientId: { in: [lead.id, leadB.id, memberB.id, nadia.id] } } });
    expect(rows.map((r) => r.recipientId)).toEqual([leadB.id]);
    const audit = await prisma.auditLog.findFirst({ where: { actorId: opsMember.id, entity: 'PROFILE', entityId: prof.b } });
    expect(audit?.meta).toMatchObject({ event: 'ASK_SALES_TO_ADD', clientUserId: `${T}-newclient` });
  });

  it('is refused to Sales users and the Viewer', async () => {
    expect((await ask(nadia, { clientUserId: `${T}-x`, profileId: prof.a1 })).status).toBe(403);
    expect((await ask(lead, { clientUserId: `${T}-x`, profileId: prof.a1 })).status).toBe(403);
    expect((await ask(viewer, { clientUserId: `${T}-x`, profileId: prof.a1 })).status).toBe(403);
  });

  it('gives a friendly message for an unknown profile and refuses a project already in the portal', async () => {
    const unknown = await ask(opsMember, { clientUserId: `${T}-x`, profileId: randomUUID() });
    expect(unknown.status).toBe(404);
    expect(unknown.body.message).toBe(PROFILE_UNKNOWN);
    expect((await ask(opsMember, { clientUserId: `${T}-alpha`, profileId: prof.a1 })).status).toBe(409);
  });

  it('is rate limited', async () => {
    for (let i = 0; i < ASK_LIMIT.max; i++) expect((await ask(opsLead, { clientUserId: `${T}-rl${i}`, profileId: prof.a1 })).status).toBe(200);
    const blocked = await ask(opsLead, { clientUserId: `${T}-rlx`, profileId: prof.a1 });
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toBe('Too many tries. Wait a minute and try again.');
  });
});
