import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-190 / ADR 0040: Sales creates maintenance projects by hand; identity is the KAM rule.

const pushed = vi.hoisted(() => ({ calls: [] as { userIds: string[]; body: string; url: string }[], live: [] as { ids: string[]; event: { type?: string; projectId?: string } }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: { type?: string; projectId?: string }) => {
    pushed.live.push({ ids, event });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async (userIds: string[], notice: { body: string; url: string }) => {
    pushed.calls.push({ userIds, body: notice.body, url: notice.url });
  },
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { dropHolds, holdProfile } from '../helpers/hold';
import { syncSource } from '../../src/modules/Sync/kam.sync';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WM-${tag}-${name}`, fullName: name, email: `wm-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
const rows = (type: string, itemId: string) =>
  prisma.notification.findMany({ where: { type, payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true, payload: true } });

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, blocked: U, gone: U, salesBlocked: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const opsPeople = () => [rakib, sumaiya, imran, mona].map((u) => u.id);
const salesPeople = () => [nadia, tanvir, lina].map((u) => u.id);

beforeAll(async () => {
  [rakib, sumaiya, imran, mona, nadia, tanvir, lina, outsider] = await Promise.all(
    ['Rakib', 'Sumaiya', 'Imran', 'Mona', 'Nadia', 'Tanvir', 'Lina', 'Outsider'].map((n) => mk(n)),
  );
  blocked = await mk('Blocked', { accountStatus: 'BLOCKED' });
  gone = await mk('Gone', { deletedAt: new Date() });
  salesBlocked = await mk('SalesBlocked', { accountStatus: 'BLOCKED' });
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: blocked.id, unitId: crafters },
      { userId: gone.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: salesBlocked.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
    ],
  });
  await prisma.user.update({ where: { id: lina.id }, data: { notifyBrowser: false } });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `wm_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wm ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `WM-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `wm_${tag}_a`, profileId: profile, clientUserId: `Harbor ${tag}`,
        name: `Harbor ${tag}`, deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WM-${tag}-` } }, [rakib.id, sumaiya.id], true);
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  const made2 = await prisma.project.findMany({ where: { clientUserId: { startsWith: `New ${tag}` } }, select: { id: true } });
  const ids2 = made2.map((p) => p.id);
  await prisma.conversation.deleteMany({ where: { projectId: { in: ids2 } } }).catch(() => undefined);
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids2 } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids2 } } });
  await prisma.syncRun.deleteMany({ where: { sourceId: { in: made.sources } } }).catch(() => undefined);
  await prisma.syncIssue.deleteMany({ where: { sourceId: { in: made.sources } } }).catch(() => undefined);
  await prisma.project.deleteMany({ where: { id: { in: ids2 } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WM-${tag}-` } } });
  const profileIds = (await prisma.profile.findMany({ where: { name: { startsWith: `wm_${tag}_` } }, select: { id: true } })).map((p) => p.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'PROFILE', entityId: { in: profileIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wm_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
let profileId = '';
const holdShifts: string[] = [];
let teamId = '';
const newClient = (n: number) => `New ${tag} ${n}`;
const create = (as: U, n: number, over: Record<string, unknown> = {}) =>
  post(as, '/maintenance', { clientUserId: newClient(n), profileId, teamId, body: 'Client wants a new banner', ...over });

beforeAll(async () => {
  const opts = (await get(lina, '/maintenance/options')).body.data; // the Leader; Nadia holds nothing yet
  profileId = opts.profiles.find((p: { name: string }) => p.name === `wm_${tag}_a`).id;
  // ADR 0060 §5.3: a Sales member sees and posts on the projects of profiles they hold now.
  holdShifts.push(await holdProfile(prisma, nadia.id, profileId));
  teamId = opts.teams.find((t: { name: string }) => t.name === `Code Crafters ${tag}`).id;
  // KAM projects always carry their identity key; the shared fixture leaves it empty.
  await prisma.project.update({ where: { id: harbor }, data: { projectKey: `harbor ${tag}|wm_${tag}_a` } });
});

describe('who may add', () => {
  it('Sales gets its own profiles and the Operation teams; Operation and read-only users are refused', async () => {
    const opts = (await get(nadia, '/maintenance/options')).body.data;
    expect(opts.teams.some((t: { name: string }) => t.name === `Sales Team A ${tag}`)).toBe(false);
    expect((await get(rakib, '/maintenance/options')).status).toBe(403);
    expect((await create(rakib, 1)).status).toBe(403);
    const viewer = await mk('Viewer', { systemRole: 'VIEWER' });
    expect((await create(viewer, 1)).status).toBe(403);
  });

  it('refuses a profile from another Sales team, a non-Operation team and an empty first message', async () => {
    const other = await prisma.profile.create({ data: { name: `wm_${tag}_other` }, select: { id: true } });
    expect((await create(nadia, 1, { profileId: other.id })).status).toBe(403);
    await prisma.profile.delete({ where: { id: other.id } });
    const salesTeam = (await prisma.membership.findFirstOrThrow({ where: { userId: nadia.id }, select: { unitId: true } })).unitId;
    expect((await create(nadia, 1, { teamId: salesTeam })).status).toBe(400);
    expect((await create(nadia, 1, { body: '' })).status).toBe(400);
    expect(await prisma.project.count({ where: { clientUserId: newClient(1) } })).toBe(0);
  });
});

describe('ADR 0102: profiles the member does not hold', () => {
  it('options list held profiles only; the Leader gets the team', async () => {
    const names = async (as: U) => (await get(as, '/maintenance/options')).body.data.profiles.map((p: { name: string }) => p.name);
    expect(await names(nadia)).toEqual([`wm_${tag}_a`]);
    expect(await names(tanvir)).toEqual([]);
    expect(await names(lina)).toEqual([`wm_${tag}_a`]);
  });

  it('lookup is refused on such a profile, with no name', async () => {
    const res = await get(tanvir, `/maintenance/lookup?clientUserId=${encodeURIComponent(`harbor ${tag}`)}&profileId=${profileId}`);
    expect([res.status, res.body.code]).toEqual([403, 'PROFILE_NOT_HELD']);
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`wm_${tag}_a|Nadia`));
  });
});

describe('lookup', () => {
  it('suggests visible projects by Client User ID and reports the exact match', async () => {
    const res = (await get(nadia, `/maintenance/lookup?clientUserId=${encodeURIComponent(`harbor ${tag}`)}&profileId=${profileId}`)).body.data;
    expect(res.matches.map((m: { id: string }) => m.id)).toContain(harbor);
    expect(res.matches[0]).toMatchObject({ tab: 'WIP' });
    expect(res.existing).toMatchObject({ id: harbor });
    const none = (await get(nadia, `/maintenance/lookup?clientUserId=${encodeURIComponent(newClient(99))}&profileId=${profileId}`)).body.data;
    expect(none).toEqual({ matches: [], existing: null });
  });
});

describe('create', () => {
  let projectId = '';

  it('makes a Maintenance project for the chosen team with the first message in its Open tab and one notification', async () => {
    const res = await create(nadia, 2, { totalValue: 1500 });
    expect(res.status).toBe(200);
    projectId = res.body.data.projectId;
    const p = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
    expect(p).toMatchObject({ status: 'MAINTENANCE', origin: 'PORTAL', sourceId: null, createdById: nadia.id, name: `${newClient(2)} | wm_${tag}_a | $1,500`, workOpen: true });
    expect(p.teamId).toBe(teamId);
    // E2E finding: one To do order for the team, set as current, unassigned, so the Lead can assign it.
    const orders = await prisma.order.findMany({ where: { projectId }, select: { id: true, kamStatus: true, opsStage: true, deliveredByTeamId: true, assigneeId: true } });
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ kamStatus: 'MAINTENANCE', opsStage: 'TODO', deliveredByTeamId: teamId, assigneeId: null });
    expect(p.currentOrderId).toBe(orders[0].id);
    const first = await prisma.workItem.findFirstOrThrow({ where: { projectId, kind: 'CLIENT_MESSAGE' }, select: { orderId: true } });
    expect(first.orderId).toBe(orders[0].id);
    await linkOpsMembers(prisma, { id: projectId }, [rakib.id]);
    const queue = (await get(rakib, '/queue')).body.data;
    expect(queue.some((i: { project: { id: string }; latestWaiting: { kind: string } }) => i.project.id === projectId && i.latestWaiting.kind === 'CLIENT_MESSAGE')).toBe(true);
    const events = await prisma.workEvent.findMany({ where: { projectId }, orderBy: { id: 'asc' }, select: { type: true, actorId: true, meta: true } });
    expect(events[0]).toMatchObject({ type: 'PROJECT_CREATED', actorId: nadia.id, meta: { side: 'SALES' } });
    expect(events.filter((e) => e.type === 'REOPENED')).toHaveLength(0);
    const notes = await prisma.notification.findMany({ where: { payload: { path: ['projectId'], equals: projectId } }, select: { type: true, recipientId: true, payload: true } });
    expect(new Set(notes.map((n) => n.type))).toEqual(new Set(['MAINTENANCE_PROJECT_CREATED']));
    // T-294: no assignee yet, so the Lead (and the away backup); ADR 0077: the line Head (Ops Manager) too.
    expect(notes.map((n) => n.recipientId)).toContain(imran.id);
    expect(notes.map((n) => n.recipientId)).toContain(mona.id);
    for (const u of [rakib, sumaiya, nadia, tanvir, lina, blocked, outsider]) expect(notes.map((n) => n.recipientId)).not.toContain(u.id);
    expect((notes[0].payload as { text: string }).text).toBe(`New maintenance project · ${newClient(2)} | wm_${tag}_a | $1,500 · from Nadia`);
    expect((await get(rakib, '/projects?tab=MAINTENANCE')).body.data.some((r: { id: string }) => r.id === projectId)).toBe(true);
  });

  it('an empty value reads "$ —"', async () => {
    const res = await create(nadia, 3); // ADR 0060: the person holding the profile
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const p = await prisma.project.findUniqueOrThrow({ where: { id: res.body.data.projectId }, select: { name: true } });
    expect(p.name).toBe(`${newClient(3)} | wm_${tag}_a | $ —`);
  });

  it('the same Client User ID + Profile (any case, extra spaces) is refused; two at once make one', async () => {
    expect((await create(lina, 2, { clientUserId: `  ${newClient(2).toUpperCase()}  ` })).status).toBe(409);
    // Nadia holds the profile and Lina leads the team: both may write, so exactly one project is made.
    const [a, b] = await Promise.all([create(nadia, 4), create(lina, 4)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await prisma.project.count({ where: { clientUserId: newClient(4) } })).toBe(1);
  });

  it('a Sales member who does not hold the profile is refused before anything is created', async () => {
    const res = await create(tanvir, 9);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You do not hold this profile. Take the profile to add a project.');
    expect(res.body.code).toBe('PROFILE_NOT_HELD');
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`wm_${tag}_a|Nadia`));
    // The same words when nobody holds it.
    await prisma.profileHold.updateMany({ where: { userId: nadia.id, profileId }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    const free = await create(tanvir, 9);
    await prisma.profileHold.updateMany({ where: { userId: nadia.id, profileId }, data: { endedAt: null, endedReason: null } });
    expect([free.status, free.body.message]).toEqual([403, res.body.message]);
    expect(await prisma.project.count({ where: { clientUserId: newClient(9) } })).toBe(0);
  });

  it('a later KAM row with the same identity makes no duplicate', async () => {
    const HEADER = ['Order Number', 'E. ID', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Category'];
    const sheet = [HEADER, ['', '', '', 'Maintenance', '2026-11-10', `WM_${tag}_A`, newClient(2), '', 'Banner']];
    const source = await prisma.sheetSource.findUniqueOrThrow({ where: { id: made.sources[0] } });
    await syncSource(source, { readTab: async () => sheet }, { trigger: 'MANUAL', userId: mona.id }, true);
    const rows = await prisma.project.findMany({ where: { projectKey: `${newClient(2).toLowerCase()}|wm_${tag}_a` }, select: { id: true, status: true, category: true } });
    expect(rows.map((r) => r.id)).toEqual([projectId]);
    // The sheet fills empty fields only; a portal-made project keeps its status.
    expect(rows[0]).toMatchObject({ status: 'MAINTENANCE', category: 'Banner' });
    sheet[1][3] = 'Delivered';
    await syncSource(source, { readTab: async () => sheet }, { trigger: 'MANUAL', userId: mona.id }, true);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { status: true } })).status).toBe('MAINTENANCE');
  });
});

describe('ADR 0126: the Super Admin adds like Sales', () => {
  it('options list every active Sales profile with its team and holder; a profile with no Sales team is left out', async () => {
    const admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
    const loose = await prisma.profile.create({ data: { name: `wm_${tag}_loose` }, select: { id: true } });
    const res = await get(admin, '/maintenance/options');
    await prisma.profile.delete({ where: { id: loose.id } });
    expect(res.status).toBe(200);
    const mine = res.body.data.profiles.find((p: { id: string }) => p.id === profileId);
    expect(mine.label).toBe(`wm_${tag}_a · Sales Team A ${tag} · Nadia`);
    expect(res.body.data.profiles.some((p: { id: string }) => p.id === loose.id)).toBe(false);
    expect(res.body.data.teams.some((t: { id: string }) => t.id === teamId)).toBe(true);
  });

  it('creates on a profile they do not hold; the project stays with the holder, the event names the Super Admin as Sales', async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { employeeId: `WM-${tag}-Admin` }, select: { id: true } });
    const look = await get(admin, `/maintenance/lookup?clientUserId=${encodeURIComponent(newClient(20))}&profileId=${profileId}`);
    expect([look.status, look.body.data.existing]).toEqual([200, null]);
    const res = await create(admin, 20);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = res.body.data.projectId;
    const p = await prisma.project.findUniqueOrThrow({ where: { id }, select: { profileId: true, createdById: true, status: true } });
    expect(p).toEqual({ profileId, createdById: admin.id, status: 'MAINTENANCE' });
    const holder = await prisma.profileHold.findFirstOrThrow({ where: { profileId, endedAt: null }, select: { userId: true } });
    expect(holder.userId).toBe(nadia.id);
    expect((await get(nadia, '/projects?tab=MAINTENANCE')).body.data.some((r: { id: string }) => r.id === id)).toBe(true);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: id, type: 'PROJECT_CREATED' }, select: { actorId: true, meta: true } });
    expect(ev).toMatchObject({ actorId: admin.id, meta: { side: 'SALES' } });
  });

  it('Sales rules stay: a member who does not hold the profile is still refused; Operation and viewers get 403', async () => {
    expect((await create(tanvir, 21)).status).toBe(403);
    expect((await get(rakib, '/maintenance/options')).status).toBe(403);
    expect((await create(rakib, 21)).status).toBe(403);
    const viewer = await mk('Viewer2', { systemRole: 'VIEWER' });
    expect((await get(viewer, '/maintenance/options')).status).toBe(403);
    expect((await create(viewer, 21)).status).toBe(403);
    expect(await prisma.project.count({ where: { clientUserId: newClient(21) } })).toBe(0);
  });
});

describe('ADR 0127: a new profile from the form', () => {
  const salesTeamA = () => prisma.orgUnit.findFirstOrThrow({ where: { name: `Sales Team A ${tag}` }, select: { id: true } });
  const admin = () => prisma.user.findFirstOrThrow({ where: { employeeId: `WM-${tag}-Admin` }, select: { id: true } });

  it('options say where a new profile goes', async () => {
    expect((await get(nadia, '/maintenance/options')).body.data.newProfile).toEqual({ allowed: true, teamName: `Sales Team A ${tag}` });
    expect((await get(await admin(), '/maintenance/options')).body.data.newProfile).toEqual({ allowed: true, teamName: null });
  });

  it('a Sales member makes the profile on their own team, holds it, and the project is on it', async () => {
    const name = `wm_${tag}_fresh`;
    const res = await create(nadia, 30, { profileId: undefined, newProfileName: name });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const made = await prisma.profile.findMany({ where: { name }, select: { id: true, salesTeamId: true } });
    expect(made).toEqual([{ id: expect.any(String), salesTeamId: (await salesTeamA()).id }]);
    const p = await prisma.project.findUniqueOrThrow({ where: { id: res.body.data.projectId }, select: { profileId: true, status: true } });
    expect(p).toEqual({ profileId: made[0].id, status: 'MAINTENANCE' });
    expect((await prisma.profileHold.findFirstOrThrow({ where: { profileId: made[0].id, endedAt: null }, select: { userId: true } })).userId).toBe(nadia.id);
    expect(await prisma.auditLog.findFirst({ where: { entity: 'PROFILE', entityId: made[0].id, action: 'CREATE' }, select: { actorId: true, meta: true } })).toMatchObject({
      actorId: nadia.id,
      meta: { auto: true, source: 'manual' },
    });
  });

  it('a member not on shift is asked to start it, and nothing is made', async () => {
    const name = `wm_${tag}_noshift`;
    const res = await create(tanvir, 31, { profileId: undefined, newProfileName: name });
    expect([res.status, res.body.message]).toEqual([409, 'Start your shift first, then add the new profile.']);
    expect(await prisma.profile.count({ where: { name } })).toBe(0);
    expect(await prisma.project.count({ where: { clientUserId: newClient(31) } })).toBe(0);
  });

  it('the Super Admin makes it with no team', async () => {
    const name = `wm_${tag}_adminnew`;
    const res = await create(await admin(), 32, { profileId: undefined, newProfileName: name });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [made] = await prisma.profile.findMany({ where: { name }, select: { id: true, salesTeamId: true } });
    expect(made.salesTeamId).toBeNull();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: res.body.data.projectId }, select: { profileId: true } })).profileId).toBe(made.id);
  });

  it('a name the portal has in another case is that profile, with no duplicate; both or neither field is refused', async () => {
    const res = await create(nadia, 33, { profileId: undefined, newProfileName: `  WM_${tag}_A ` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: res.body.data.projectId }, select: { profileId: true } })).profileId).toBe(profileId);
    expect(await prisma.profile.count({ where: { name: { equals: `wm_${tag}_a`, mode: 'insensitive' } } })).toBe(1);
    // Tanvir does not hold it: an existing profile keeps the hold rule.
    expect((await create(tanvir, 34, { profileId: undefined, newProfileName: `wm_${tag}_a` })).status).toBe(403);
    expect((await create(nadia, 35, { newProfileName: 'x' })).status).toBe(400);
    expect((await create(nadia, 35, { profileId: undefined })).status).toBe(400);
  });
});
