import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0102 §20: the Messages page. Who sees which conversation, what counts as unread, and that a Delivery held for
// QC never shows to Sales, and is new to them once it passed.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ personalChannel: (id: string) => `personal:${id}`, broadcast: async () => undefined, broadcastStrict: async () => undefined, onlineUsers: async () => [], disconnect: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
type Row = { projectId: string; unread: number; last: { text: string; byName: string; mine: boolean; side: string } };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `FM-${tag}-${name}`, fullName: name, email: `fm-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
// The search word keeps the rows of other tests and local data out.
const messages = async (as: U, query = 'tab=all') => {
  const res = await get(as, `/messages?q=${tag}&${query}`);
  expect(res.status).toBe(200);
  return { rows: res.body.data as Row[], meta: res.body.meta as { total: number; totalPage: number; tabs: { unread: number; all: number } } };
};
const ids = (r: { rows: Row[] }) => r.rows.map((x) => x.projectId);

let rakib: U, sumi: U, lead: U, other: U, lina: U, mina: U, admin: U;
let mine = '', theirs = '', old = '', profileId = '', sourceId = '';
const units: string[] = [];
const MIN = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const say = (projectId: string, by: U, fromSide: 'SALES' | 'OPERATION', body: string, createdAt: Date, over: Record<string, unknown> = {}) =>
  prisma.workItem.create({ data: { projectId, kind: 'WORK_UPDATE', status: 'NEW', fromSide, body, createdById: by.id, createdAt, ...over }, select: { id: true } });

beforeAll(async () => {
  [rakib, sumi, lead, other, lina, mina, admin] = await Promise.all([mk('Rakib'), mk('Sumi'), mk('Lead'), mk('Other'), mk('Lina'), mk('Mina'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const line = await unit('Line', 'SERVICE_LINE', await dept('OPERATION'));
  const team = await unit('Team', 'TEAM', line);
  const otherTeam = await unit('Other team', 'TEAM', line);
  const sales = await unit('Sales', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: team },
      { userId: sumi.id, unitId: team },
      { userId: lead.id, unitId: team, position: 'HEAD' },
      { userId: other.id, unitId: otherTeam, position: 'HEAD' },
      { userId: lina.id, unitId: sales, position: 'HEAD' },
      { userId: mina.id, unitId: sales },
    ],
  });
  invalidateOrgTree();
  const profileName = `fm_${tag}`;
  profileId = (await prisma.profile.create({ data: { name: profileName, salesTeamId: sales }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `fm ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const project = async (n: string, assigneeId: string) => {
    const { id } = await prisma.project.create({
      data: { orderNumber: `FM-${tag}-${n}`, sourceId, rowHash: 'h', profileName, profileId, clientUserId: `${n} ${tag}`, name: n, deliveredBy: 'x', teamId: team, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() },
      select: { id: true },
    });
    const order = await prisma.order.create({ data: { projectId: id, orderKey: `FM-${tag}-${n}`, orderNumber: `FM-${tag}-${n}`, kamStatus: 'WIP', assigneeId }, select: { id: true } });
    await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
    return id;
  };
  mine = await project('mine', rakib.id);
  theirs = await project('theirs', sumi.id);
  old = await project('old', rakib.id);
  await say(mine, lina, 'SALES', 'First from Sales', ago(60));
  await say(mine, lina, 'SALES', 'Second from Sales', ago(50));
  await say(theirs, lina, 'SALES', 'For Sumi only', ago(40));
  await say(old, lina, 'SALES', 'Long ago', ago(60 * 24 * 40));
});

afterAll(async () => {
  const projects = { in: [mine, theirs, old] };
  const userIds = { in: [rakib, sumi, lead, other, lina, mina, admin].map((u) => u.id) };
  await prisma.project.updateMany({ where: { id: projects }, data: { currentOrderId: null } });
  await prisma.workItem.deleteMany({ where: { projectId: projects } });
  await prisma.workProjectRead.deleteMany({ where: { userId: userIds } });
  await prisma.threadArchive.deleteMany({ where: { userId: userIds } });
  await prisma.order.deleteMany({ where: { projectId: projects } });
  await prisma.project.deleteMany({ where: { id: projects } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: userIds } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userIds } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('GET /work/messages', () => {
  it('needs a login', async () => expect((await request(app).get('/api/v1/work/messages')).status).toBe(401));

  it('a member sees only their own orders, the newest message first, and nothing older than 30 days as unread', async () => {
    const all = await messages(rakib);
    expect(ids(all)).toEqual([mine, old]);
    expect(all.rows[0]).toMatchObject({ unread: 2, last: { text: 'Second from Sales', byName: 'Lina', mine: false, side: 'SALES' } });
    expect(all.rows[1].unread).toBe(0);
    expect(ids(await messages(rakib, 'tab=unread'))).toEqual([mine]);
    expect(all.meta).toMatchObject({ total: 2, unread: 2, archived: 0, archivedUnread: 0 });
  });

  it('the Leader sees the team, another team nothing, and a Sales member who holds no profile nothing', async () => {
    expect(ids(await messages(lead))).toEqual([theirs, mine, old]);
    expect((await messages(other)).meta).toMatchObject({ total: 0, unread: 0 });
    expect(ids(await messages(mina))).toEqual([]);
    expect(ids(await messages(admin))).toEqual([theirs, mine, old]);
  });

  it('a Sales member sees the conversations of a profile while they hold it', async () => {
    const now = new Date();
    const shift = await prisma.shift.create({ data: { name: `FM shift ${tag}`, startTime: '09:00', endTime: '17:00' }, select: { id: true } });
    const session = await prisma.shiftSession.create({ data: { userId: mina.id, shiftId: shift.id, startedAt: now, plannedEndAt: new Date(now.getTime() + 480 * MIN) }, select: { id: true } });
    const hold = await prisma.profileHold.create({ data: { profileId, userId: mina.id, shiftId: shift.id, shiftSessionId: session.id, startedAt: now }, select: { id: true } });
    expect(ids(await messages(mina))).toEqual([theirs, mine, old]);
    await prisma.profileHold.delete({ where: { id: hold.id } });
    await prisma.shiftSession.delete({ where: { id: session.id } });
    await prisma.shift.delete({ where: { id: shift.id } });
    expect(ids(await messages(mina))).toEqual([]);
  });

  it('a running project nobody wrote on comes after the others, and never under Unread', async () => {
    await prisma.workItem.updateMany({ where: { projectId: old }, data: { cancelledAt: new Date() } });
    await prisma.project.update({ where: { id: old }, data: { sourceId: null } });
    const all = await messages(lead);
    expect(ids(all)).toEqual([theirs, mine, old]);
    expect(all.rows[2]).toMatchObject({ unread: 0, last: null });
    expect(ids(await messages(lead, 'tab=all&limit=2&page=2'))).toEqual([old]);
    expect(ids(await messages(rakib))).toEqual([mine, old]);
    expect(ids(await messages(lead, 'tab=unread'))).toEqual([theirs, mine]);
    expect(ids(await messages(other))).toEqual([]);
    await prisma.workItem.updateMany({ where: { projectId: old }, data: { cancelledAt: null } });
    await prisma.project.update({ where: { id: old }, data: { sourceId } });
  });

  it('pages', async () => {
    const second = await messages(lead, 'tab=all&limit=2&page=2');
    expect(ids(second)).toEqual([old]);
    expect(second.meta).toMatchObject({ total: 3, totalPage: 2 });
    expect((await get(lead, '/messages?tab=other')).status).toBe(400);
  });

  it('unread=1 keeps only chats with unread messages, with search, Archived and paging, for each role', async () => {
    // Leader: two unread chats and one silent running project; the silent one leaves the list.
    const on = await messages(lead, 'tab=all&unread=1');
    expect(ids(on)).toEqual([theirs, mine]);
    expect(on.meta.total).toBe(2);
    expect(ids(await messages(lead, 'tab=all&unread=1&limit=1&page=2'))).toEqual([mine]);
    expect((await messages(lead, 'tab=all&unread=1&limit=1')).meta).toMatchObject({ total: 2, totalPage: 2 });
    // The search still applies: a word that matches nothing leaves nothing.
    const none = await get(lead, `/messages?q=${tag}-nothing&tab=all&unread=1`);
    expect(none.body.data).toEqual([]);
    // A member and a Sales member see only their own unread chats; another team sees none.
    expect(ids(await messages(rakib, 'tab=all&unread=1'))).toEqual([mine]);
    expect(ids(await messages(other, 'tab=all&unread=1'))).toEqual([]);
    // With Archived: only the archived chats that have something unread.
    const archive = (method: 'put' | 'delete') => request(app)[method](`/api/v1/work/projects/${mine}/archive`).set(auth(rakib.id));
    await archive('put');
    expect(ids(await messages(rakib, 'tab=archived&unread=1'))).toEqual([mine]);
    expect(ids(await messages(rakib, 'tab=all&unread=1'))).toEqual([]);
    await archive('delete');
    expect((await get(lead, '/messages?unread=2')).status).toBe(400);
  });

  it('an archived project is only under Archived, for that person, and its new messages still count', async () => {
    const archive = (u: U, method: 'put' | 'delete') => request(app)[method](`/api/v1/work/projects/${mine}/archive`).set(auth(u.id));
    expect((await archive(rakib, 'put')).status).toBe(200);
    expect((await get(rakib, `/projects/${mine}?peek=1`)).body.data.archivedForMe).toBe(true);
    const all = await messages(rakib);
    expect(ids(all)).toEqual([old]);
    expect(all.meta).toMatchObject({ unread: 2, archived: 1, archivedUnread: 2 });
    expect(ids(await messages(rakib, 'tab=archived'))).toEqual([mine]);
    expect(ids(await messages(lead))).toEqual([theirs, mine, old]);
    expect(ids(await messages(lead, 'tab=archived'))).toEqual([]);
    expect((await archive(rakib, 'delete')).status).toBe(200);
    expect(ids(await messages(rakib))).toEqual([mine, old]);
  });

  it('the menu count is every unread message, and opening the order marks it read', async () => {
    const count = async (u: U) => (await get(u, '/counts')).body.data.unreadMessages;
    expect(await count(rakib)).toBe(2);
    // A Super Admin has a count too: the same number as above the list.
    const all = await messages(admin);
    expect(await count(admin)).toBe(all.meta.unread);
    expect(all.meta.unread).toBeGreaterThanOrEqual(all.rows.reduce((n, r) => n + r.unread, 0));
    expect(all.meta.unread).toBeGreaterThan(0);
    expect((await get(rakib, `/projects/${mine}`)).status).toBe(200);
    expect(await count(rakib)).toBe(0);
    expect(ids(await messages(rakib, 'tab=unread'))).toEqual([]);
    expect(ids(await messages(rakib))).toEqual([mine, old]);
    // Only for the person who opened it, and their own message is not new to them.
    expect(ids(await messages(lead, 'tab=unread'))).toEqual([theirs, mine]);
    await say(mine, rakib, 'OPERATION', 'On it', new Date());
    expect(await count(rakib)).toBe(0);
    expect((await messages(rakib)).rows[0].last).toMatchObject({ text: 'On it', mine: true });
  });

  it('a Delivery held for QC is not shown to Sales, and is unread for them once it passed', async () => {
    const held = await say(theirs, sumi, 'OPERATION', 'Hidden delivery', ago(5), { updateType: 'DELIVERY', qcState: 'PENDING', status: null });
    expect((await messages(lead)).rows.find((r) => r.projectId === theirs)?.last.text).toBe('Delivery: Hidden delivery');
    const before = (await messages(lina)).rows.find((r) => r.projectId === theirs);
    expect(before).toMatchObject({ unread: 0, last: { text: 'For Sumi only' } });
    // Sales opens the order while it is still held, then it passes.
    expect((await get(lina, `/projects/${theirs}`)).status).toBe(200);
    await prisma.workItem.update({ where: { id: held.id }, data: { qcState: 'PASSED', status: 'NEW', qcById: lead.id, qcAt: new Date() } });
    expect((await messages(lina, 'tab=unread')).rows.find((r) => r.projectId === theirs)).toMatchObject({ unread: 1, last: { text: 'Delivery: Hidden delivery' } });
  });

  it('what one Sales person dealt with is not unread for the next one; what they only read still is', async () => {
    const unreadOf = async (u: U) => (await messages(u)).rows.find((r) => r.projectId === mine)?.unread;
    const next = lina;
    await prisma.workProjectRead.deleteMany({ where: { userId: next.id, projectId: mine } });
    const ask = await say(mine, rakib, 'OPERATION', 'Which logo?', new Date());
    await prisma.workProjectRead.create({ data: { userId: mina.id, projectId: mine, lastReadAt: new Date() } });
    const before = await unreadOf(next);
    expect(before).toBeGreaterThan(0);
    // Marked: that message and those before it are done. One that came before the mark was pressed but after it is not.
    const later = await say(mine, rakib, 'OPERATION', 'And which colour?', new Date());
    await prisma.workEvent.create({ data: { projectId: mine, itemId: ask.id, type: 'TURN_CLEARED', actorId: mina.id, meta: { side: 'SALES', how: 'ACKNOWLEDGED', marked: true } } });
    expect(await unreadOf(next)).toBe(1);
    // A mark by Operation changes nothing for Sales.
    await prisma.workEvent.create({ data: { projectId: mine, itemId: later.id, type: 'TURN_CLEARED', actorId: lead.id, meta: { side: 'OPERATION', how: 'DONE', marked: true } } });
    expect(await unreadOf(next)).toBe(1);
    // A reply by another Sales person answers everything before it, for Sales only.
    const leadBefore = (await unreadOf(lead)) ?? 0;
    await say(mine, mina, 'SALES', 'The blue one', new Date());
    expect(await unreadOf(next)).toBe(0);
    expect(await unreadOf(lead)).toBe(leadBefore + 1);
  });
});
