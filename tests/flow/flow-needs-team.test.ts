import { randomInt, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// 2026-12-30 "Needs a team": an order that needs a team is only for the Operations Manager(s) of its one service line
// and the Super Admin; a service with no line (or several) is the Super Admin's alone, with a sync issue. The card says
// why it waits; the dialog reads Delivered By fresh from the sheet; a second save is refused with who gave it.
// Real database; assertions look only at this file's rows.

vi.mock('../../src/lib/prisma', async () => ({ prisma: (await import('../helpers/db')).createTestPrisma() }));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
const { fanouts } = vi.hoisted(() => ({ fanouts: [] as { userIds: string[]; event: { type: string; teamId?: string } }[] }));
vi.mock('../../src/modules/Notification/notification.fanout', () => ({ queueFanout: async (x: { userIds: string[]; event: { type: string } }) => void fanouts.push(x) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { closestTeam } from '../../src/modules/Flow/flow.sheetTeam';
import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';
import { kamSheet } from '../../src/modules/Work/work.kamImport';
import { projectNotice } from '../../src/modules/Work/work.notify';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `NT-${tag}-${name}`, fullName: `${name} ${tag}`, email: `nt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let admin: U, mgrA: U, mgrA2: U, mgrB: U;
let lineA = '', lineB = '', tA1 = '', tA2 = '', tB = '', sourceId = '';
let realCurrent: string | null = null;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const LINE_A = `Needs line A ${tag}`;
const TWIN = `Twin line ${tag}`;
const num = (name: string) => `NT-${tag}-${name}`;

const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const opsDept = async () => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const id = (await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  units.push(id);
  return id;
};
type In = { category?: string; serviceLineId?: string; deliveredBy?: string; sheetRow?: number; kam?: 'WIP' | 'DELIVERED'; teamId?: string };
const order = async (name: string, o: In) => {
  const id = (
    await prisma.project.create({
      data: { orderNumber: num(name), rowHash: 'h', profileName: `nt_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`, teamId: o.teamId ?? null, serviceLineId: o.serviceLineId ?? null, category: o.category ?? null, status: 'WIP', lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  // Due long ago, so these rows come first in the dashboard cards.
  const oid = (
    await prisma.order.create({
      data: { projectId: id, orderKey: num(name), orderNumber: num(name), kamStatus: o.kam ?? 'WIP', deliveredBy: o.deliveredBy ?? null, deliveredByTeamId: o.teamId ?? null, sourceId, sheetRow: o.sheetRow ?? null, deadlineAt: new Date('2001-01-01') },
      select: { id: true },
    })
  ).id;
  await prisma.project.update({ where: { id }, data: { currentOrderId: oid } });
  orders[name] = oid;
};

type Card = { orderId: string; why: string; sheetRow: number | null };
const overview = async (who: U) => {
  const res = await request(app).get('/api/v1/flow/overview').set(auth(who.id));
  expect(res.status).toBe(200);
  return res.body.data as { counts: { needsTeam: number }; assignTeam: Card[] };
};
const needsTeam = async (who: U, q = tag) => (await request(app).get('/api/v1/flow/orders').query({ q, status: 'needsTeam' }).set(auth(who.id))).body.data.map((r: { orderId: string }) => r.orderId) as string[];
const mine = (ids: string[]) => Object.keys(orders).filter((k) => ids.includes(orders[k])).sort();
const choices = (who: U, name: string) => request(app).get('/api/v1/flow/team-choices').query({ orderId: orders[name] }).set(auth(who.id));
const assign = (who: U, name: string, body: Record<string, unknown>) => request(app).post(`/api/v1/flow/orders/${orders[name]}/team`).set(auth(who.id)).send(body);
const sheetTeam = (who: U, name: string) => request(app).get(`/api/v1/flow/orders/${orders[name]}/sheet-team`).set(auth(who.id));

beforeAll(async () => {
  [admin, mgrA, mgrA2, mgrB] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('MgrA'), mk('MgrAtwo'), mk('MgrB')]);
  const ops = await opsDept();
  lineA = await unit(LINE_A, 'SERVICE_LINE', ops);
  lineB = await unit(`Needs line B ${tag}`, 'SERVICE_LINE', ops);
  const twin1 = await unit(TWIN, 'SERVICE_LINE', ops);
  // The same name in another case (a parent holds each name once).
  await unit(TWIN.toLowerCase(), 'SERVICE_LINE', ops);
  tA1 = await unit(`Falcon ${tag}`, 'TEAM', lineA);
  tA2 = await unit(`Harbor ${tag}`, 'TEAM', lineA);
  tB = await unit(`Bluebird ${tag}`, 'TEAM', lineB);
  await prisma.membership.createMany({
    data: [
      { userId: mgrA.id, unitId: lineA, position: 'HEAD' },
      { userId: mgrA2.id, unitId: lineA, position: 'DEPUTY' },
      { userId: mgrB.id, unitId: lineB, position: 'HEAD' },
      { userId: mgrB.id, unitId: twin1, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  // ADR 0147: lists show only orders of the tab marked Current. One tab may be Current: this file borrows the flag
  // and gives it back in afterAll.
  realCurrent = (await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } }))?.id ?? null;
  if (realCurrent) await prisma.sheetSource.update({ where: { id: realCurrent }, data: { isCurrent: false } });
  sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(1000 + randomInt(0, 800), randomInt(0, 12), 1)), spreadsheetId: `nt-${tag}`, tabName: `NT ${tag}`, isCurrent: true, createdById: admin.id }, select: { id: true } })).id;

  // The service line from the category, whatever its case; from the project's own line; none; two lines of one name.
  await order('lineA', { category: LINE_A.toUpperCase(), sheetRow: 5 });
  await order('lineB', { serviceLineId: lineB, deliveredBy: 'Mystery crew', sheetRow: 6 });
  await order('noLine', { category: `Nowhere ${tag}`, sheetRow: 7 });
  await order('twin', { category: TWIN, sheetRow: 8 });
  await order('deliveredA', { category: LINE_A, kam: 'DELIVERED', sheetRow: 9 });
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `NT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.notification.deleteMany({ where: { OR: [{ projectId: { in: ids } }, { recipientId: { in: userIds } }] } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ids, ...Object.values(orders)] } }] } });
  if (sourceId) await prisma.syncIssue.deleteMany({ where: { sourceId } });
  if (sourceId) await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  if (realCurrent) await prisma.sheetSource.update({ where: { id: realCurrent }, data: { isCurrent: true } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('who sees an order that needs a team', () => {
  it('a Manager sees only their own line\'s open rows, in the cards, the counts, the list and search; another line\'s Manager sees none of them', async () => {
    for (const who of [mgrA, mgrA2]) {
      expect(mine(await needsTeam(who))).toEqual(['lineA']);
      const o = await overview(who);
      expect(mine(o.assignTeam.map((c) => c.orderId))).toEqual(['lineA']);
      expect(o.assignTeam.find((c) => c.orderId === orders.lineA)).toMatchObject({ why: 'Delivered By is empty', sheetRow: 5 });
    }
    expect(mine(await needsTeam(mgrB))).toEqual(['lineB']);
    expect((await overview(mgrB)).assignTeam.find((c) => c.orderId === orders.lineB)).toMatchObject({ why: 'Sheet says "Mystery crew", not a portal team', sheetRow: 6 });
    // Search by the other line's order number finds nothing.
    expect(await needsTeam(mgrA, num('lineB'))).toEqual([]);
    expect(await needsTeam(mgrB, num('lineA'))).toEqual([]);
    // The count is the list: the count of the Needs-a-team status equals its rows of the same person.
    for (const who of [mgrA, mgrB]) {
      const total = (await request(app).get('/api/v1/flow/orders').query({ tab: 'all', status: 'needsTeam' }).set(auth(who.id))).body.meta.total;
      expect((await overview(who)).counts.needsTeam).toBe(total);
    }
  });

  it('a service with no service line, or two lines of one name: Super Admin only, with the Why text and one sync issue', async () => {
    expect(mine(await needsTeam(admin))).toEqual(['lineA', 'lineB', 'noLine', 'twin']);
    for (const who of [mgrA, mgrA2, mgrB]) expect(mine(await needsTeam(who))).not.toContain('noLine');
    expect(mine(await needsTeam(mgrB))).not.toContain('twin');
    const cards = (await overview(admin)).assignTeam;
    expect(cards.find((c) => c.orderId === orders.noLine)).toMatchObject({ why: `Service "Nowhere ${tag}" has no service line. Super Admin chooses.`, sheetRow: 7 });
    expect(cards.find((c) => c.orderId === orders.twin)?.why).toBe(`Service "${TWIN}" has no service line. Super Admin chooses.`);
    await overview(admin);
    const issues = await prisma.syncIssue.findMany({ where: { sourceId }, select: { sheetRow: true, reason: true, detail: true } });
    expect(issues.sort((a, b) => a.sheetRow - b.sheetRow)).toEqual([
      { sheetRow: 7, reason: 'BAD_VALUE', detail: `Service "Nowhere ${tag}" has no service line. Super Admin chooses.` },
      { sheetRow: 8, reason: 'BAD_VALUE', detail: `Service "${TWIN}" has no service line. Super Admin chooses.` },
    ]);
    // A Manager cannot open its choices or assign it (403); the Super Admin can.
    for (const who of [mgrA, mgrB]) {
      expect((await choices(who, 'noLine')).status).toBe(403);
      expect((await assign(who, 'noLine', { teamIds: [who === mgrA ? tA1 : tB] })).status).toBe(403);
      expect((await sheetTeam(who, 'noLine')).status).toBe(403);
    }
    expect((await choices(mgrB, 'lineA')).status).toBe(403);
    expect((await assign(mgrB, 'lineA', { teamIds: [tB] })).status).toBe(403);
    expect((await choices(admin, 'noLine')).status).toBe(200);
  });

  it('the order page of a Needs-a-team order opens only for its line\'s Managers and the Super Admin', async () => {
    const page = (who: U, name: string) => request(app).get(`/api/v1/flow/projects/${projects[name]}`).set(auth(who.id));
    for (const who of [mgrA, mgrA2, admin]) expect((await page(who, 'lineA')).status).toBe(200);
    expect((await page(mgrB, 'lineA')).status).toBe(403);
    expect((await page(mgrA, 'lineB')).status).toBe(403);
    for (const who of [mgrA, mgrB]) expect((await page(who, 'noLine')).status).toBe(403);
    expect((await page(admin, 'noLine')).status).toBe(200);
  });

  it('notifications for a new order with no team go to its line\'s Managers; with no service line, only the Super Admin, in the bell', async () => {
    const tree = await getOrgTree();
    const heard = async (name: string) => {
      const n = await projectNotice(prisma as never, tree, projects[name], { type: NOTIFICATION_TYPE.ORDER_ADDED, to: ['OPERATION'], fromSide: null, actorId: null, popup: true, extra: { orderNumber: num(name) } });
      await n.publish();
      return (await prisma.notification.findMany({ where: { projectId: projects[name], type: 'ORDER_ADDED' }, select: { recipientId: true } })).map((r) => r.recipientId);
    };
    const a = await heard('lineA');
    expect(a).toEqual(expect.arrayContaining([mgrA.id, mgrA2.id]));
    for (const u of [mgrB, admin]) expect(a).not.toContain(u.id);
    const b = await heard('lineB');
    expect(b).toContain(mgrB.id);
    for (const u of [mgrA, mgrA2, admin]) expect(b).not.toContain(u.id);
    fanouts.length = 0;
    const x = await heard('noLine');
    for (const u of [mgrA, mgrA2, mgrB]) expect(x).not.toContain(u.id);
    // 2026-12-30: the one exception to ADR 0056: a new order with no service line is in the Super Admin's bell.
    expect(x).toContain(admin.id);
    for (const u of [mgrA, mgrA2, mgrB]) expect(fanouts.some((f) => f.userIds.includes(u.id))).toBe(false);
    // Any other work notice on that project still skips the Super Admin.
    const other = await projectNotice(prisma as never, tree, projects.noLine, { type: NOTIFICATION_TYPE.WORK_ITEM_NEW, to: ['OPERATION'], fromSide: 'SALES', actorId: null, popup: true });
    expect(other.recipients).not.toContain(admin.id);
  });
});

describe('GET /flow/orders/:orderId/sheet-team', () => {
  const HEADER = ['Order Number', 'Delivered By', 'Profile Name', 'Client User ID'];
  const realRead = kamSheet.readTab;
  const realSource = kamSheet.currentSource;
  const tabWith = (rows: Record<number, [string, string]>) => {
    const out: string[][] = [HEADER];
    for (let r = 2; r <= 12; r++) out.push(rows[r] ? [rows[r][0], rows[r][1], 'p', 'c'] : [`other-${r}`, '', 'p', 'c']);
    return out;
  };
  const useSheet = (rows: Record<number, [string, string]> | 'down') => {
    kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: `nt-${tag}`, tabName: `NT ${tag}` });
    kamSheet.readTab = async () => {
      if (rows === 'down') throw new Error('Quota exceeded');
      return tabWith(rows);
    };
  };
  afterAll(() => {
    kamSheet.readTab = realRead;
    kamSheet.currentSource = realSource;
  });

  it('empty, own team (case and spaces ignored), another Manager\'s team, and text that is no team', async () => {
    useSheet({ 5: [num('lineA'), ''] });
    expect((await sheetTeam(mgrA, 'lineA')).body.data).toEqual({ source: 'sheet', text: null, sheetRow: 5, match: 'empty', team: null, manager: null, closest: null });

    useSheet({ 5: [num('lineA'), `  FALCON   ${tag} `] });
    expect((await sheetTeam(mgrA, 'lineA')).body.data).toMatchObject({ source: 'sheet', match: 'own', team: { id: tA1, name: `Falcon ${tag}` }, closest: null });

    useSheet({ 5: [num('lineA'), `Bluebird ${tag} | Rifat`] });
    expect((await sheetTeam(mgrA, 'lineA')).body.data).toMatchObject({ match: 'other', team: { id: tB, name: `Bluebird ${tag}` }, manager: `MgrB ${tag}` });
    // The Super Admin may choose any team, so for them it is their own.
    expect((await sheetTeam(admin, 'lineA')).body.data).toMatchObject({ match: 'own', team: { id: tB } });

    useSheet({ 5: [num('lineA'), `Falcn ${tag}`] });
    expect((await sheetTeam(mgrA, 'lineA')).body.data).toMatchObject({ match: 'unknown', text: `Falcn ${tag}`, team: null, closest: { id: tA1, name: `Falcon ${tag}` } });

    useSheet({ 5: [num('lineA'), 'Zebra crew'] });
    expect((await sheetTeam(mgrA, 'lineA')).body.data).toMatchObject({ match: 'unknown', closest: null });
  });

  it('finds a moved row by its order number; an unreadable sheet answers with the last sync; another line\'s Manager is refused', async () => {
    useSheet({ 5: ['someone else', 'x'], 10: [`#${num('lineA').toLowerCase()}`, `Harbor ${tag}`] });
    expect((await sheetTeam(mgrA, 'lineA')).body.data).toMatchObject({ source: 'sheet', sheetRow: 10, match: 'own', team: { id: tA2 } });

    await prisma.order.update({ where: { id: orders.lineA }, data: { deliveredBy: 'Old crew' } });
    try {
      useSheet('down');
      const res = await sheetTeam(mgrA, 'lineA');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ source: 'lastSync', text: 'Old crew', sheetRow: 5, match: 'unknown', team: null, manager: null, closest: null });
    } finally {
      await prisma.order.update({ where: { id: orders.lineA }, data: { deliveredBy: null } });
    }
    useSheet({ 5: [num('lineA'), ''] });
    expect((await sheetTeam(mgrB, 'lineA')).status).toBe(403);
  });

  it('closest: only when exactly one team clearly matches', () => {
    const teams = [{ name: 'FSD Team 4' }, { name: 'FSD Team 14' }, { name: 'Pixel Crew' }];
    expect(closestTeam('Pixel Crw', teams)).toEqual({ name: 'Pixel Crew' });
    expect(closestTeam('pixelcrew | Rifat', teams)).toEqual({ name: 'Pixel Crew' });
    expect(closestTeam('FSD Team', teams)).toBeNull();
    expect(closestTeam('Nobody', teams)).toBeNull();
  });
});

describe('Choose team: a save after someone else gave the team', () => {
  it('the second Manager of the line gets "Already given to {team} by {name}" and nothing changes; the line\'s Managers get the refresh event', async () => {
    fanouts.length = 0;
    const first = await assign(mgrA, 'lineA', { teamIds: [tA1], expectNoTeam: true });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // The other Manager of the line (not a member of the team) hears projects_changed, so the row leaves their table.
    expect(fanouts.some((f) => f.event.type === 'projects_changed' && f.userIds.includes(mgrA2.id))).toBe(true);
    expect(fanouts.some((f) => f.userIds.includes(mgrB.id))).toBe(false);

    const second = await assign(mgrA2, 'lineA', { teamIds: [tA2], expectNoTeam: true });
    expect(second.status).toBe(409);
    expect(second.body.message).toBe(`Already given to Falcon ${tag} by MgrA ${tag}`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orders.lineA }, select: { deliveredByTeamId: true } })).deliveredByTeamId).toBe(tA1);
    expect(await prisma.workEvent.count({ where: { orderId: orders.lineA, type: 'TEAM_CHANGED' } })).toBe(1);
    // Given by the Super Admin to another line's team: still the clear message, not a 404.
    const third = await assign(admin, 'lineB', { teamIds: [tA1] });
    expect(third.status).toBe(200);
    expect((await assign(mgrB, 'lineB', { teamIds: [tB], expectNoTeam: true })).body.message).toBe(`Already given to Falcon ${tag} by Admin ${tag}`);
  });

  it('names the KAM sheet when the sync gave it, and "someone" when no event says who', async () => {
    await order('bySheet', { category: LINE_A });
    await prisma.order.update({ where: { id: orders.bySheet }, data: { deliveredByTeamId: tA2, deliveredBy: `Harbor ${tag}` } });
    await prisma.workEvent.create({ data: { projectId: projects.bySheet, orderId: orders.bySheet, type: 'TEAM_ASSIGNED', meta: { teamId: tA2 } } });
    const res = await assign(mgrA, 'bySheet', { teamIds: [tA1], expectNoTeam: true });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`Already given to Harbor ${tag} by KAM sheet`);

    await order('quiet', { category: LINE_A, teamId: tA2 });
    expect((await assign(mgrA, 'quiet', { teamIds: [tA1], expectNoTeam: true })).body.message).toBe(`Already given to Harbor ${tag} by someone`);
    // Without expectNoTeam the usual change of team still works, once confirmed.
    expect((await assign(mgrA, 'quiet', { teamIds: [tA1] })).status).toBe(409);
    expect((await assign(mgrA, 'quiet', { teamIds: [tA1], confirmMainChange: true })).status).toBe(200);
  });
});
