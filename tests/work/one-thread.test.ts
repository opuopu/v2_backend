import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0106: one client + profile + team is one thread. Two teams never share one; the automatic run adds an
// order only to the thread of the team its Delivered By names (ADR 0107); a thread without a team belongs to the Managers of the service line named as its category.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', () => ({ queueFanout: async () => undefined }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

const { gone, deleteObject } = vi.hoisted(() => {
  const keys: string[] = [];
  return { gone: keys, deleteObject: vi.fn(async (key: string) => void keys.push(key)) };
});
vi.mock('../../src/lib/storage', async (real) => ({ ...(await real<object>()), deleteObject }));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { autoImportNew, kamSheet } from '../../src/modules/Work/work.kamImport';
import { kamFillLimiter } from '../../src/modules/Work/work.kamFill';
import { findHeaders } from '../../src/lib/google/headers';
import { syncOrdersFromTab } from '../../src/modules/Work/work.orderSync';
import { linesOfCategory } from '../../src/modules/Work/work.lines';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { ...over, employeeId: `OT-${tag}-${name}`, fullName: name, email: `ot-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

let admin: U, sales: U, opu: U, fahim: U, cmsBoss: U, leadA: U, leadB: U, memberA: U;
let teamA = '';
let teamB = '';
let sourceId = '';
const units: string[] = [];
const shifts: string[] = [];
const alpha = `ot_${tag}_alpha`;
const client = (n: number) => `OT${tag}-${n}`;
const num = (n: number) => `OT-${tag.toUpperCase()}-${n}`; // ADR 0143: order keys are upper case
const NAME_A = `OT Team A ${tag}`;
const NAME_B = `OT Team B ${tag}`;
// The service lines carry the names of the sheet's categories.
const WEB = `Website Development ${tag}`;
const GAME = `Game ${tag}`;
const CMS = `CMS ${tag}`;

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet', 'Category'];
type R = { order: string; client: string; team?: string; status?: string; sheet?: string; category?: string; date?: string; };
const row = (r: R) => [r.order, r.team ?? '', r.status ?? 'WIP', r.date ?? '20/12/2026', alpha, r.client, '$500', '$100', '30/12/2026 18:00', r.sheet ?? `https://docs.example/${r.order}`, r.category ?? WEB];
let tab: string[][] = [];
const sheet = (...rows: R[]) => {
  tab = [HEADER, ...rows.map(row)];
};

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const { id } = await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } });
  units.push(id);
  return id;
};

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const patchTeam = (as: U, id: string, teamId: string) => request(app).patch(`/api/v1/work/projects/${id}/team`).set(auth(as.id)).send({ teamId });
const create = (c: string) => post(sales, '/work/kam-import', { clientUserId: c, profileName: alpha });
const newThread = (c: string, orderNumber?: string) => post(sales, '/work/kam-import/order', { clientUserId: c, profileName: alpha, ...(orderNumber ? { orderNumber } : {}) });
const fill = async (as: U, id: string) => {
  await kamFillLimiter.reset(id);
  return post(as, `/work/projects/${id}/kam-fill`);
};
const assign = (as: U, orderId: string, teamId: string) => post(as, `/flow/orders/${orderId}/team`, { teamId });
const sees = async (as: U, id: string) => (await get(as, `/work/projects/${id}`)).status === 200;
const say = (as: U, id: string, body: string, kind = 'WORK_UPDATE') => post(as, `/work/projects/${id}/items`, { kind, body, attachments: [] });
/** The client's threads, by first order. */
const threads = async (c: string) =>
  (await prisma.project.findMany({ where: { clientUserId: c }, select: { id: true, teamId: true, orders: { select: { id: true, orderKey: true, deliveredByTeamId: true }, orderBy: { orderKey: 'asc' } } } })).sort((a, b) =>
    (a.orders[0]?.orderKey ?? '').localeCompare(b.orders[0]?.orderKey ?? ''),
  );
const shape = async (c: string) => (await threads(c)).map((t) => [t.orders.map((o) => o.orderKey), t.teamId]);
const heard = async (projectId: string) => (await prisma.notification.findMany({ where: { projectId }, select: { recipientId: true } })).map((n) => n.recipientId);
const bodies = async (id: string) => (await prisma.workItem.findMany({ where: { projectId: id }, select: { body: true } })).map((i) => i.body).sort();

beforeAll(async () => {
  [sales, opu, fahim, cmsBoss, leadA, leadB, memberA] = await Promise.all(['Sales', 'Opu', 'Fahim', 'Cms', 'LeadA', 'LeadB', 'MemberA'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const ops = await dept('OPERATION');
  const web = await unit(WEB, 'SERVICE_LINE', ops);
  const game = await unit(GAME, 'SERVICE_LINE', ops);
  const cms = await unit(CMS, 'SERVICE_LINE', ops);
  teamA = await unit(NAME_A, 'TEAM', web);
  teamB = await unit(NAME_B, 'TEAM', cms);
  const salesTeam = await unit(`OT sales ${tag}`, 'TEAM', await unit(`OT sales line ${tag}`, 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      // One person manages two service lines; a second Manager shares the first.
      { userId: opu.id, unitId: web, position: 'HEAD' },
      { userId: opu.id, unitId: game, position: 'HEAD' },
      { userId: fahim.id, unitId: web, position: 'HEAD' },
      { userId: cmsBoss.id, unitId: cms, position: 'HEAD' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: memberA.id, unitId: teamA },
      { userId: sales.id, unitId: salesTeam },
    ],
  });
  const profileId = (await prisma.profile.create({ data: { name: alpha, salesTeamId: salesTeam }, select: { id: true } })).id;
  shifts.push(await holdProfile(prisma, sales.id, profileId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ot ${tag}`, createdById: sales.id },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `ot ${tag}` });
  kamSheet.readTab = async () => tab;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `OT${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.syncRun.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ids, ...orderIds] } }, { actorId: { in: userIds } }] } });
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await dropHolds(prisma, [sales.id], shifts);
  await prisma.profile.deleteMany({ where: { name: alpha } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.designation.deleteMany({ where: { name: `OT role ${tag}` } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('a client the portal does not have', () => {
  it('gives each order without a team its own thread, and orders of one team one thread', async () => {
    const c = client(1);
    sheet({ order: num(10), client: c, category: CMS }, { order: num(11), client: c }, { order: num(12), client: c, team: NAME_A }, { order: num(13), client: c, team: NAME_A });
    const res = await create(c);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.threads).toBe(3);
    expect(await shape(c)).toEqual([[[num(10)], null], [[num(11)], null], [[num(12), num(13)], teamA]]);
  });

  it('two orders given to one team become one thread with both conversations; another team gets its own', async () => {
    const c = client(1);
    const [t10, t11, t12] = await threads(c);
    expect((await say(sales, t10.id, 'Note about ten', 'CLIENT_MESSAGE')).status).toBe(200);
    expect((await say(sales, t11.id, 'Note about eleven', 'CLIENT_MESSAGE')).status).toBe(200);
    const b = await assign(cmsBoss, t10.orders[0].id, teamB);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const a = await assign(opu, t11.orders[0].id, teamA);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data.projectId).toBe(t12.id);
    expect(await shape(c)).toEqual([[[num(10)], teamB], [[num(11), num(12), num(13)], teamA]]);
    expect(await prisma.project.count({ where: { id: t11.id } })).toBe(0);
    expect(await bodies(t12.id)).toEqual(['Note about eleven']);
    expect(await bodies(t10.id)).toEqual(['Note about ten']);
    // Neither team opens the other's thread.
    expect(await sees(leadA, t12.id)).toBe(true);
    expect(await sees(leadA, t10.id)).toBe(false);
    expect(await sees(leadB, t12.id)).toBe(false);
  });
});

describe('before there is a team', () => {
  it('the Managers of the service line see it, write in it and hear of it; the Manager of another line does not', async () => {
    const c = client(2);
    sheet({ order: num(20), client: c });
    const id = (await create(c)).body.data.project.id as string;
    expect(await heard(id)).toEqual(expect.arrayContaining([opu.id, fahim.id]));
    expect(await heard(id)).not.toContain(cmsBoss.id);
    for (const u of [opu, fahim]) {
      expect((await get(u, `/work/projects/${id}`)).body.data).toMatchObject({ mySide: 'OPERATION', readOnly: false });
      expect((await say(u, id, 'I will look at it')).status).toBe(200);
    }
    expect((await say(sales, id, 'Client is waiting', 'CLIENT_MESSAGE')).status).toBe(200);
    expect(await sees(cmsBoss, id)).toBe(false);
    expect((await say(cmsBoss, id, 'Not mine')).status).toBe(404);
    for (const u of [leadA, memberA]) expect(await sees(u, id)).toBe(false);

    const [t] = await threads(c);
    // Needs a team (D.5): a Manager outside the order's service line is refused with 403.
    expect((await assign(cmsBoss, t.orders[0].id, teamB)).status).toBe(403);
    expect((await assign(opu, t.orders[0].id, teamA)).status).toBe(200);
    expect(await sees(leadA, id)).toBe(true);
    expect(await sees(cmsBoss, id)).toBe(false);
  });

  it('one Manager of two lines gets the orders of both, and gives them to a team', async () => {
    const c = client(22);
    sheet({ order: num(22), client: c, category: GAME });
    const id = (await create(c)).body.data.project.id as string;
    expect(await heard(id)).toEqual([opu.id]);
    expect(await sees(fahim, id)).toBe(false);
    const [t] = await threads(c);
    expect((await assign(opu, t.orders[0].id, teamA)).status).toBe(200);
  });

  it('finds the line by its name, whatever the case; a category with no line is every Manager\'s', async () => {
    const tree = await getOrgTree();
    expect(linesOfCategory(tree, ` ${WEB.toUpperCase()} `)).toHaveLength(1);
    expect([linesOfCategory(tree, `Unknown ${tag}`), linesOfCategory(tree, null)]).toEqual([[], []]);
    const c = client(23);
    sheet({ order: num(23), client: c, category: `Unknown ${tag}` });
    const id = (await create(c)).body.data.project.id as string;
    for (const u of [opu, fahim, cmsBoss]) expect(await sees(u, id)).toBe(true);
  });
});

describe('Managers of service lines', () => {
  it('a wrong Category: the Manager cannot give the order to a team of another line; the Super Admin can, and the Manager no longer sees it', async () => {
    const c = client(31);
    sheet({ order: num(310), client: c, category: CMS });
    expect((await create(c)).status).toBe(201);
    const [t] = await threads(c);
    expect(await sees(cmsBoss, t.id)).toBe(true);
    // 2026-12-30: an Operations Manager may choose only teams under their own service line(s).
    const refused = await assign(cmsBoss, t.orders[0].id, teamA);
    expect(refused.status).toBe(403);
    expect(refused.body.message).toBe('Pick one of your own teams.');
    const res = await assign(admin, t.orders[0].id, teamA);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ team: { id: teamA } });
    expect(await shape(c)).toEqual([[[num(310)], teamA]]);
    expect(await sees(cmsBoss, res.body.data.projectId)).toBe(false);
    expect(await sees(opu, res.body.data.projectId)).toBe(true);
    expect(await sees(leadA, res.body.data.projectId)).toBe(true);
  });

  it('the Super Admin gives one Manager several lines and one line several Managers; a team Leader may also be a Manager (ADR 0146)', async () => {
    const line = await unit(`AI Development ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
    invalidateOrgTree();
    const designationId = (await prisma.designation.create({ data: { name: `OT role ${tag}` }, select: { id: true } })).id;
    const add = (userId: string, position: string) => post(admin, '/memberships', { userId, unitId: line, position, designationId });
    expect((await add(cmsBoss.id, 'HEAD')).status).toBe(201);
    const second = await add(opu.id, 'HEAD');
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(await prisma.membership.count({ where: { unitId: line, position: 'HEAD' } })).toBe(2);
    const leaderToo = await add(leadA.id, 'HEAD');
    expect(leaderToo.status, JSON.stringify(leaderToo.body)).toBe(201);
    expect(await prisma.membership.count({ where: { unitId: line, position: 'HEAD' } })).toBe(3);
    // The same from Settings, Service lines, Add Operations Manager.
    const lead = (as: U, userId: string, unitId = line) => request(app).patch(`/api/v1/org-units/${unitId}/lead`).set(auth(as.id)).send({ userId });
    expect((await lead(opu, fahim.id)).status).toBe(403);
    const fourth = await lead(admin, fahim.id);
    expect(fourth.status, JSON.stringify(fourth.body)).toBe(200);
    expect(await prisma.membership.count({ where: { unitId: line, position: 'HEAD' } })).toBe(4);
    await prisma.membership.deleteMany({ where: { unitId: line, userId: fahim.id } });
    expect((await add(fahim.id, 'MEMBER')).status).toBe(409);
    expect((await post(opu, '/memberships', { userId: fahim.id, unitId: line, position: 'HEAD', designationId })).status).toBe(403);
  });
});

describe('a client the portal has', () => {
  it('ADR 0150: says so, and New order with an empty Delivered By adds the order to the project with a team', async () => {
    const c = client(3);
    sheet({ order: num(30), client: c, team: NAME_A });
    const id = (await create(c)).body.data.project.id as string;
    sheet({ order: num(30), client: c, team: NAME_A }, { order: num(31), client: c });
    const card = (await get(sales, `/work/kam-import?clientUserId=${c}`)).body.data.rows[0];
    expect(card.existing.id).toBe(id);
    const res = await newThread(c, num(31));
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.body.message).toBe(`Order #${num(31)} added to ${c}.`);
    expect(await shape(c)).toEqual([[[num(30), num(31)], teamA]]);
    expect(await prisma.order.findFirstOrThrow({ where: { projectId: id, orderKey: num(31) }, select: { deliveredByTeamId: true } })).toEqual({ deliveredByTeamId: teamA });
    // ADR 0118: a row in the sync log, started by this person.
    const run = await prisma.syncRun.findFirst({ where: { userId: sales.id, message: 'New order from KAM' }, orderBy: { startedAt: 'desc' } });
    expect(run).toMatchObject({ trigger: 'MANUAL', created: 1 });
    expect(run!.details).toMatchObject({ created: 0, joined: 1, skipped: 0, items: [expect.objectContaining({ kind: 'joined', orderNumber: num(31), teamId: teamA, projectId: id })] });
    expect(await sees(leadA, id)).toBe(true);
    // The same order never comes in twice.
    expect((await newThread(c, num(31))).status).toBe(409);
    expect((await newThread(c)).status).toBe(409);
  });

  it('an order whose Delivered By names the team joins that team thread', async () => {
    const c = client(3);
    sheet({ order: num(30), client: c, team: NAME_A }, { order: num(31), client: c }, { order: num(32), client: c, team: NAME_A });
    expect((await newThread(c)).body.message).toBe(`Order #${num(32)} added to ${c}.`);
    expect(await shape(c)).toEqual([[[num(30), num(31), num(32)], teamA]]);
    const run = await prisma.syncRun.findFirst({ where: { userId: sales.id, message: 'New order from KAM' }, orderBy: { startedAt: 'desc' } });
    expect(run).toMatchObject({ created: 1, details: { created: 0, joined: 1, skipped: 0, items: [expect.objectContaining({ kind: 'joined', orderNumber: num(32), team: NAME_A })] } });
  });
});

describe('Sync from KAM', () => {
  it('adds the orders of this team, names the ones without a team, and says nothing of another team', async () => {
    const c = client(4);
    sheet({ order: num(40), client: c, team: NAME_A });
    const id = (await create(c)).body.data.project.id as string;
    sheet(
      { order: num(40), client: c, team: NAME_A },
      { order: num(41), client: c, team: NAME_A },
      { order: num(42), client: c, team: NAME_B },
      { order: num(43), client: c },
      { order: num(44), client: c, status: 'Delivered' },
    );
    const res = await fill(leadA, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.noTeam).toEqual([num(43)]);
    expect(JSON.stringify(res.body)).not.toContain(num(42));
    expect(await shape(c)).toEqual([[[num(40), num(41)], teamA]]);
    // The person fills the sheet and presses again at once: that press is not made to wait.
    sheet({ order: num(40), client: c, team: NAME_A }, { order: num(41), client: c, team: NAME_A }, { order: num(43), client: c, team: NAME_A });
    const again = await post(leadA, `/work/projects/${id}/kam-fill`);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data.noTeam).toBeUndefined();
    expect(await shape(c)).toEqual([[[num(40), num(41), num(43)], teamA]]);
  });

  it('one thread never takes the sheet of another', async () => {
    const c = client(5);
    sheet({ order: num(50), client: c, team: NAME_A }, { order: num(51), client: c, team: NAME_B, sheet: 'https://docs.example/b', status: 'Revision', date: '22/12/2026' });
    await create(c);
    const [a, b] = await threads(c);
    await prisma.project.update({ where: { id: a.id }, data: { instructionUrl: null } });
    expect((await fill(leadA, a.id)).status).toBe(200);
    expect(await prisma.project.findUniqueOrThrow({ where: { id: a.id }, select: { instructionUrl: true, status: true, teamId: true } })).toEqual({ instructionUrl: `https://docs.example/${num(50)}`, status: 'WIP', teamId: teamA });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('REVISION');
  });

  it('gives a thread without a team the team the sheet names, in the thread that team has already', async () => {
    const c = client(6);
    sheet({ order: num(60), client: c, team: NAME_A }, { order: num(61), client: c }, { order: num(62), client: c });
    await create(c);
    const [a, t61, t62] = await threads(c);
    sheet({ order: num(60), client: c, team: NAME_A }, { order: num(61), client: c, team: NAME_A }, { order: num(62), client: c, team: NAME_B });
    const joined = await fill(sales, t61.id);
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(joined.body.data.projectId).toBe(a.id);
    expect(joined.body.data.filled).toContain('teamId');
    const own = await fill(sales, t62.id);
    expect(own.body.data.projectId).toBeUndefined();
    expect(await shape(c)).toEqual([[[num(60), num(61)], teamA], [[num(62)], teamB]]);
    expect(await sees(leadB, t62.id)).toBe(true);
  });
});

describe('the automatic run (ADR 0107)', () => {
  it('a new client: one thread per team with that team set; an empty or unlinked Delivered By gets its own thread with no team (ADR 0149)', async () => {
    const c = client(7);
    sheet(
      { order: num(70), client: c, team: NAME_A },
      { order: num(71), client: c, status: 'Delivered' },
      { order: num(72), client: c, team: NAME_A },
      { order: num(73), client: c },
      { order: num(74), client: c, team: NAME_B },
      { order: num(75), client: c, team: 'Nobody Crew' },
    );
    const out = await autoImportNew();
    expect(out).toMatchObject({ status: 'done', created: 5, joined: 0 });
    expect(await shape(c)).toEqual([[[num(70), num(72)], teamA], [[num(71)], null], [[num(73)], null], [[num(74)], teamB], [[num(75)], null]]);
    const [a, , , b] = await threads(c);
    expect(a.orders.every((o) => o.deliveredByTeamId === teamA)).toBe(true);
    expect(b.orders.every((o) => o.deliveredByTeamId === teamB)).toBe(true);
    expect(await heard(a.id)).toContain(leadA.id);
    if (out.status !== 'done') throw new Error('not done');
    // ADR 0118: the same result, order by order, for the sync log.
    const mine = out.log.items.filter((i) => i.client === c);
    expect(out.log).toMatchObject({ created: 5, joined: 0 });
    expect(mine.filter((i) => i.kind === 'created' && i.teamId).map((i) => [i.orderNumber, i.teamId, i.projectId]).sort()).toEqual([
      [num(70), teamA, a.id],
      [num(72), teamA, a.id],
      [num(74), teamB, b.id],
    ]);
    // ADR 0149: a delivered order is looked at like any other; with no team it waits in Needs a team.
    expect(mine.filter((i) => i.kind === 'created' && !i.teamId).map((i) => i.orderNumber).sort()).toEqual([num(71), num(73), num(75)]);
    expect(mine.filter((i) => i.kind === 'skipped')).toEqual([]);
    expect(mine.every((i) => i.profile === alpha)).toBe(true);
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    expect(await threads(c)).toHaveLength(5);
  });

  it('ADR 0149: a new client whose orders have an empty Delivered By gets a thread per order with no team; no Order Number is skipped', async () => {
    const c = client(79);
    sheet({ order: num(790), client: c }, { order: num(791), client: c }, { order: '', client: c, team: NAME_A });
    const out = await autoImportNew();
    expect(out).toMatchObject({ created: 2, joined: 0 });
    expect(await shape(c)).toEqual([[[num(790)], null], [[num(791)], null]]);
    if (out.status !== 'done') throw new Error('not done');
    expect(out.log.items.filter((i) => i.client === c && i.kind === 'skipped').map((i) => i.reason)).toEqual(['Missing: Order Number']);
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
  });

  it("a new order joins the thread its Delivered By team has with this client, once, and both sides hear of it", async () => {
    const c = client(32);
    sheet({ order: num(320), client: c, team: NAME_A });
    const id = (await create(c)).body.data.project.id as string;
    await prisma.notification.deleteMany({ where: { projectId: id } });
    sheet({ order: num(320), client: c, team: NAME_A }, { order: num(321), client: c, team: NAME_A });
    const joined = await autoImportNew();
    expect(joined).toMatchObject({ created: 0, joined: 1 });
    if (joined.status !== 'done') throw new Error('not done');
    expect(joined.log.items.filter((i) => i.client === c)).toEqual([expect.objectContaining({ kind: 'joined', orderNumber: num(321), teamId: teamA, projectId: id })]);
    expect(await shape(c)).toEqual([[[num(320), num(321)], teamA]]);
    expect(await heard(id)).toEqual(expect.arrayContaining([leadA.id, sales.id]));
    expect(await heard(id)).not.toContain(leadB.id);
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    expect(await shape(c)).toEqual([[[num(320), num(321)], teamA]]);
  });

  it('ADR 0120: of the orders in the portal exactly status, deadline, amount and Instruction Sheet follow the sheet', async () => {
    const c = client(37);
    sheet({ order: num(370), client: c, team: NAME_A, sheet: 'https://docs.example/old' });
    const id = (await create(c)).body.data.project.id as string;
    const order = () =>
      prisma.order.findFirstOrThrow({ where: { projectId: id, orderKey: num(370) }, select: { kamStatus: true, startDate: true, deadlineAt: true, valueCents: true, instructionUrl: true, deliveredByTeamId: true, deliveredBy: true, orderNumber: true } });
    const thread = () => prisma.project.findUniqueOrThrow({ where: { id }, select: { clientUserId: true, profileId: true, teamId: true, name: true, totalValueCents: true } });
    const was = await order();
    const threadWas = await thread();
    // Everything changes in the sheet: status, dates, amount, link, and also Delivered By and the profile's team.
    sheet({ order: num(370), client: c, team: NAME_B, status: 'Revision', date: '22/12/2026', sheet: 'https://docs.example/new' });
    tab[1][HEADER.indexOf('Delivered Amount')] = '$250';
    tab[1][HEADER.indexOf('Total Project Value')] = '$900';
    tab[1][HEADER.indexOf('Deli_Last_Time')] = '25/01/2027 18:00';
    const headers = findHeaders(HEADER);
    if (!headers.ok) throw new Error('headers');
    const counts = await syncOrdersFromTab(sourceId, tab, headers.columns, new Date(), true);
    const after = await order();
    expect(after).toEqual({
      ...was,
      kamStatus: 'REVISION',
      deadlineAt: new Date('2027-01-25T12:00:00.000Z'),
      valueCents: BigInt(25000),
      instructionUrl: 'https://docs.example/new',
    });
    // Never the team, the client, the profile, the start date or anything else of the thread.
    expect(await thread()).toEqual(threadWas);
    expect(counts.updated).toEqual([
      expect.objectContaining({
        projectId: id,
        orderNumber: num(370),
        teamId: teamA,
        client: c,
        changes: [
          { field: 'Order status', from: 'WIP', to: 'REVISION' },
          { field: 'Deadline', from: was.deadlineAt!.toISOString(), to: '2027-01-25T12:00:00.000Z' },
          { field: 'Amount', from: '$100.00', to: '$250.00' },
          { field: 'Instruction Sheet', from: 'https://docs.example/old', to: 'https://docs.example/new' },
        ],
      }),
    ]);
    // A blank cell changes nothing.
    tab[1][HEADER.indexOf('Delivered Amount')] = '';
    tab[1][HEADER.indexOf('Instruction Sheet')] = '';
    tab[1][HEADER.indexOf('Deli_Last_Time')] = '';
    expect((await syncOrdersFromTab(sourceId, tab, headers.columns, new Date(), true)).updated).toEqual([]);
    expect(await order()).toEqual(after);
    // Fill from KAM inside the thread still takes the start date.
    tab[1][HEADER.indexOf('Instruction Sheet')] = 'https://docs.example/new';
    tab[1][HEADER.indexOf('Delivered By')] = NAME_A;
    expect((await fill(sales, id)).status).toBe(200);
    expect((await order()).startDate).not.toEqual(was.startDate);
  });

  it('ADR 0150: a known client: a new order with blank or unknown Delivered By joins the project with a team, a missing sheet is skipped; another team gets its own thread; a delivered order joins', async () => {
    const c = client(33);
    sheet({ order: num(330), client: c, team: NAME_A });
    const id = (await create(c)).body.data.project.id as string;
    sheet(
      { order: num(330), client: c, team: NAME_A },
      { order: num(331), client: c },
      { order: num(332), client: c, team: NAME_B },
      { order: num(333), client: c, team: NAME_A, status: 'Delivered' },
      { order: num(334), client: c, team: NAME_A, sheet: ' ' },
      { order: num(335), client: c, team: 'Nobody Crew' },
    );
    const out = await autoImportNew();
    expect(out).toMatchObject({ status: 'done', created: 1, joined: 3 });
    if (out.status !== 'done') throw new Error('not done');
    expect(await shape(c)).toEqual([[[num(330), num(331), num(333), num(335)], teamA], [[num(332)], teamB]]);
    const [a, b] = await threads(c);
    expect(a.id).toBe(id);
    // The new thread has its team and the order's own status.
    expect(await prisma.order.findFirstOrThrow({ where: { projectId: b.id }, select: { kamStatus: true, deliveredByTeamId: true } })).toEqual({ kamStatus: 'WIP', deliveredByTeamId: teamB });
    expect(await prisma.order.findFirstOrThrow({ where: { projectId: id, orderKey: num(333) }, select: { kamStatus: true } })).toEqual({ kamStatus: 'DELIVERED' });
    const skipped = out.log.items.filter((i) => i.client === c && i.kind === 'skipped').map((i) => [i.orderNumber, i.reason]);
    expect(skipped.sort()).toEqual([[num(334), 'Missing: Instruction Sheet']]);
    // Never a second order for one the portal has.
    expect(await autoImportNew()).toMatchObject({ created: 0, joined: 0 });
    expect(await prisma.order.count({ where: { project: { clientUserId: c } } })).toBe(5);
  });

  it('ADR 0120: a new client whose only order is delivered or cancelled gets its thread, with that status', async () => {
    const c = client(38);
    sheet({ order: num(380), client: c, team: NAME_A, status: 'Delivered' }, { order: num(381), client: c, team: NAME_B, status: 'Cancelled' });
    expect(await autoImportNew()).toMatchObject({ created: 2, joined: 0 });
    expect(await shape(c)).toEqual([[[num(380)], teamA], [[num(381)], teamB]]);
    const statuses = await prisma.order.findMany({ where: { project: { clientUserId: c } }, orderBy: { orderKey: 'asc' }, select: { kamStatus: true } });
    expect(statuses.map((o) => o.kamStatus)).toEqual(['DELIVERED', 'CANCELLED']);
    const projects = await prisma.project.findMany({ where: { clientUserId: c }, orderBy: { createdAt: 'asc' }, select: { status: true } });
    expect(projects.map((p) => p.status).sort()).toEqual(['CANCELLED', 'DELIVERED']);
  });
});

describe('changing the team of one order', () => {
  it('moves that order and what was written about it; the old team loses it at once', async () => {
    const c = client(8);
    sheet({ order: num(80), client: c, team: NAME_A, date: '10/12/2026' }, { order: num(81), client: c, team: NAME_A, date: '20/12/2026' });
    const id = (await create(c)).body.data.project.id as string;
    const [t] = await threads(c);
    const [o80, o81] = t.orders;
    await prisma.order.updateMany({ where: { projectId: id }, data: { assigneeId: memberA.id, assignedAt: new Date() } });
    expect((await say(sales, id, 'About eighty one', 'CLIENT_MESSAGE')).status).toBe(200); // order 81 is current
    expect((await post(sales, `/work/projects/${id}/items`, { kind: 'CLIENT_MESSAGE', body: 'About eighty', attachments: [], orderId: o80.id })).status).toBe(200);

    // The old team's own people cannot move it.
    for (const u of [leadA, memberA]) expect((await patchTeam(u, id, teamB)).status).toBe(403);
    const moved = await patchTeam(sales, id, teamB);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const to = moved.body.data.projectId as string;
    expect(to).not.toBe(id);
    expect(await shape(c)).toEqual([[[num(80)], teamA], [[num(81)], teamB]]);
    expect(await bodies(id)).toEqual(['About eighty']);
    expect(await bodies(to)).toEqual(['About eighty one']);
    // The new Leader hears of it, sees the old messages and has it to assign; the old team keeps only its own order.
    expect(await heard(to)).toContain(leadB.id);
    expect(await sees(leadB, to)).toBe(true);
    for (const u of [leadA, memberA, opu]) expect(await sees(u, to)).toBe(false);
    expect(await sees(memberA, id)).toBe(true);
    expect(await sees(leadB, id)).toBe(false);
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o81.id }, select: { assigneeId: true, deliveredByTeamId: true } })).toEqual({ assigneeId: null, deliveredByTeamId: teamB });
    expect((await prisma.project.findUniqueOrThrow({ where: { id } })).currentOrderId).toBe(o80.id);

    // And back: it joins the thread the first team still has; nothing is left behind.
    const back = await patchTeam(sales, to, teamA);
    expect(back.body.data.projectId, JSON.stringify(back.body)).toBe(id);
    expect(await shape(c)).toEqual([[[num(80), num(81)], teamA]]);
    expect(await sees(leadB, id)).toBe(false);
    expect(await bodies(id)).toEqual(['About eighty', 'About eighty one']);
  });

  it('a message goes to the team of its own thread only', async () => {
    const c = client(9);
    sheet({ order: num(90), client: c, team: NAME_A }, { order: num(91), client: c, team: NAME_B });
    await create(c);
    const [, b] = await threads(c);
    const res = await say(sales, b.id, 'For team B', 'CLIENT_MESSAGE');
    const to = (await prisma.notification.findMany({ where: { itemId: res.body.data.itemId }, select: { recipientId: true } })).map((n) => n.recipientId);
    expect(to).toContain(leadB.id);
    expect(to).not.toContain(leadA.id);
  });
});

describe('deleting a wrong thread (ADR 0109)', () => {
  const del = (as: U, id: string) => request(app).delete(`/api/v1/flow/projects/${id}`).set(auth(as.id));
  const rowOf = async (as: U, id: string) => (await get(as, `/flow/projects/${id}`)).body.data;

  it('only the Super Admin, and only while no order has a team', async () => {
    const c = client(60);
    sheet({ order: num(600), client: c }, { order: num(601), client: c, team: NAME_A });
    await create(c);
    const [open, given] = await threads(c);
    expect(given.teamId).toBe(teamA);
    expect((await rowOf(admin, open.id)).canDelete).toBe(true);
    expect((await rowOf(admin, given.id)).canDelete).toBe(false);
    for (const u of [sales, opu]) {
      expect((await rowOf(u, open.id)).canDelete).toBe(false);
      expect((await del(u, open.id)).status).toBe(403);
    }
    expect((await del(leadA, open.id)).status).toBe(403);
    expect((await del(admin, given.id)).status).toBe(409);
    expect((await del(admin, randomUUID())).status).toBe(404);
    expect((await del(admin, 'x')).status).toBe(404);
    expect(await threads(c)).toHaveLength(2);

    // A team came in after the page was opened.
    expect((await assign(admin, open.orders[0].id, teamB)).status).toBe(200);
    expect((await del(admin, open.id)).status).toBe(409);
    expect(await threads(c)).toHaveLength(2);
  });

  it('takes the messages, issues, meetings, chat and files with it, and nothing of another thread', async () => {
    const c = client(61);
    sheet({ order: num(610), client: c }, { order: num(611), client: c, team: NAME_A });
    await create(c);
    const [wrong, other] = await threads(c);
    const ids = [wrong.id, other.id];
    expect((await say(sales, wrong.id, 'Wrong one', 'CLIENT_MESSAGE')).status).toBe(200);
    expect((await say(sales, other.id, 'Keep me', 'CLIENT_MESSAGE')).status).toBe(200);
    const line = (await prisma.orgUnit.findFirstOrThrow({ where: { name: WEB }, select: { id: true } })).id;
    const file = (kind: string, id: string) => `${kind}/${tag}/${id}`;
    for (const id of ids) {
      const item = await prisma.workItem.findFirstOrThrow({ where: { projectId: id }, select: { id: true } });
      await prisma.workItemAttachment.create({ data: { itemId: item.id, key: file('work', id), name: 'a', contentType: 'image/png', size: 1 } });
      await prisma.issueEntry.create({ data: { orderNumber: num(610), projectId: id, clientName: c, summary: 's', serviceLineId: line, createdById: sales.id, attachments: { create: { key: file('issue', id), name: 'a', contentType: 'image/png', size: 1, uploadedById: sales.id } } } });
      await prisma.updateMeeting.create({ data: { projectId: id, scheduledAt: new Date(), createdById: sales.id, recording: { create: { key: file('rec', id), contentType: 'video/mp4', size: 1, uploadedById: sales.id } } } });
      const conv = await prisma.conversation.create({ data: { type: 'PROJECT', projectId: id, name: 'g', createdById: sales.id }, select: { id: true } });
      await prisma.message.create({ data: { conversationId: conv.id, senderId: sales.id, body: 'hi', clientId: randomUUID(), attachments: { create: { fileKey: file('chat', id), name: 'a', mimeType: 'image/png', sizeBytes: 1 } } } });
    }
    gone.length = 0;
    // A file that fails does not bring the thread back.
    deleteObject.mockRejectedValueOnce(new Error('storage down'));
    const res = await del(admin, wrong.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(gone).toHaveLength(3);
    expect(gone.every((k) => k.endsWith(wrong.id))).toBe(true);
    expect(await shape(c)).toEqual([[[num(611)], teamA]]);
    const left = async (id: string) =>
      Promise.all([prisma.order.count({ where: { projectId: id } }), prisma.workItem.count({ where: { projectId: id } }), prisma.updateMeeting.count({ where: { projectId: id } }), prisma.conversation.count({ where: { projectId: id } }), prisma.notification.count({ where: { projectId: id } })]);
    expect(await left(wrong.id)).toEqual([0, 0, 0, 0, 0]);
    expect((await left(other.id)).every((n) => n > 0)).toBe(true);
    expect(await prisma.issueEntry.count({ where: { clientName: c } })).toBe(1);
    const convs = { conversation: { projectId: other.id } };
    await prisma.message.deleteMany({ where: convs });
    await prisma.conversation.deleteMany({ where: { projectId: other.id } });
  });

  it('the automatic run does not make it again; Sales does, by hand', async () => {
    const c = client(62);
    sheet({ order: num(620), client: c, team: NAME_A });
    expect(await autoImportNew()).toMatchObject({ created: 1 });
    const [t] = await threads(c);
    expect(t.teamId).toBe(teamA);
    // ADR 0109: only a thread without a team can be deleted, so take the team off first, as a person would.
    await prisma.order.updateMany({ where: { projectId: t.id }, data: { deliveredByTeamId: null } });
    await prisma.project.update({ where: { id: t.id }, data: { teamId: null } });
    expect((await del(admin, t.id)).status).toBe(200);
    expect(await autoImportNew()).toMatchObject({ created: 0, skipped: [] });
    expect(await threads(c)).toHaveLength(0);
    // An order that came later is not held back.
    sheet({ order: num(620), client: c, team: NAME_A }, { order: num(621), client: c, team: NAME_A });
    expect(await autoImportNew()).toMatchObject({ created: 1 });
    expect(await shape(c)).toEqual([[[num(621)], teamA]]);
  });

  it('the New order box lists the threads by team and the orders a new thread would take', async () => {
    const c = client(63);
    const find = async (who: string) => (await get(sales, `/work/kam-import?clientUserId=${who}`)).body.data.rows[0];
    const first = [{ order: num(630), client: c }, { order: num(631), client: c, team: NAME_A }];
    sheet(...first);
    await create(c);
    sheet(...first, { order: num(632), client: c }, { order: num(640), client: client(64) }, { order: num(641), client: client(64), team: NAME_A });
    await prisma.kamRow.deleteMany({ where: { sourceId } });
    const known = await find(c);
    expect(known.threads.map((t: { team: string | null; orderNumber: string }) => `${t.team} ${t.orderNumber}`).sort()).toEqual([`${NAME_A} ${num(631)}`, `null ${num(630)}`].sort());
    expect(known.orderNumbers).toEqual([num(632)]);
    expect(await find(client(64))).toMatchObject({ threads: [], orderNumbers: [num(640), num(641)] });
  });
});
