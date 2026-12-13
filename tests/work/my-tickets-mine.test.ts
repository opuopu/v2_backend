import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-339 / ADR 0073: My tickets lists only what waits on me; Acknowledged, Done and Clear. Test cases 1-7 of the task,
// plus a Manager's Mine (ADR 0074 self-assign).

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => true }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MM-${tag}-${name}`, fullName: name, email: `mm-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let mona: U, imran: U, rafi: U, sumon: U, sara: U, nadia: U, nila: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const shifts: string[] = [];
let crafters = '';
let salesTeam = '';
let sourceId = '';
let profP = '';
let profQ = '';
let profFree = '';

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
const profile = async (name: string) =>
  (await prisma.profile.create({ data: { name: `${name}_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
const project = async (name: string, profileId: string, assigneeId: string) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `MM-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `mm_${tag}`, profileId, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: crafters, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const o = (
    await prisma.order.create({
      data: {
        projectId: id, orderKey: `MM-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: crafters, assigneeId, assignedAt: new Date(Date.now() - DAY),
        opsStage: 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: new Date(Date.now() + 5 * DAY), lastLogAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  orders[name] = o;
  await prisma.project.update({ where: { id }, data: { currentOrderId: o } });
  return id;
};

beforeAll(async () => {
  [mona, imran, rafi, sumon, sara, nadia, nila, admin] = await Promise.all([
    mk('Mona'), mk('Imran'), mk('Rafi'), mk('Sumon'), mk('Sara'), mk('Nadia'), mk('Nila'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rafi.id, unitId: crafters },
      { userId: sumon.id, unitId: crafters },
      { userId: sara.id, unitId: salesTeam, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
      { userId: nila.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mm ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  profP = await profile('mm_p');
  profQ = await profile('mm_q');
  profFree = await profile('mm_free');
  for (const n of ['One', 'Ack', 'Done', 'Clear', 'Issue', 'Count', 'Held', 'Follow']) await project(n, profP, rafi.id);
  await project('FreeA', profFree, sumon.id);
  await project('MgrOwn', profP, mona.id);
  shifts.push(await holdProfile(prisma, nadia.id, profP));
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MM-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ticketIds, ...ids, ...Object.values(orders)] } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.conversation.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await dropHolds(prisma, userIds, shifts);
  await prisma.profile.deleteMany({ where: { id: { in: [profP, profQ, profFree] } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const say = async (as: U, name: string, kind: string, body: string) => {
  const res = await post(as, `/work/projects/${projects[name]}/items`, { kind, body, attachments: [], readyToShare: false });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body.data.itemId as string;
};
type Row = { projectId: string; group: string; type: string; clientIssue: unknown };
const list = async (as: U, filter = 'WAITING_ON_ME') => {
  const res = await get(as, `/work/my-tickets?filter=${filter}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as { counts: { waitingOnMe: number; clear: number }; rows: Row[]; side: string; role: string };
};
const meCount = async (as: U) => (await list(as)).counts.waitingOnMe;
const stage = async (as: U, name: string) => {
  const res = await get(as, `/work/projects/${projects[name]}/work-stage`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
const turn = (as: U, name: string, action: string) => post(as, `/work/projects/${projects[name]}/turn`, { action });
const clearTab = async (as: U) => list(as, 'CLEAR');
const inList = async (as: U, name: string, filter = 'WAITING_ON_ME') => (await list(as, filter)).rows.some((r) => r.projectId === projects[name]);
const lineOf = async (name: string) =>
  ((await prisma.workEvent.findFirst({ where: { projectId: projects[name], type: 'TURN_CLEARED' }, orderBy: { id: 'desc' }, select: { meta: true } }))?.meta as { line?: string } | undefined)?.line;

describe('T-339 · My tickets: only mine', () => {
  it('case 1: two Sales messages put one ticket in my list; my reply moves it to theirs', async () => {
    const [rafiBefore, nadiaBefore] = [await meCount(rafi), await meCount(nadia)];
    await say(nadia, 'One', 'CLIENT_MESSAGE', 'First message');
    await say(nadia, 'One', 'CLIENT_MESSAGE', 'Second message');
    expect(await meCount(rafi)).toBe(rafiBefore + 1);
    expect(await meCount(nadia)).toBe(nadiaBefore);
    await say(rafi, 'One', 'WORK_UPDATE', 'Reply from Ops');
    expect(await meCount(rafi)).toBe(rafiBefore);
    expect(await meCount(nadia)).toBe(nadiaBefore + 1);
    expect(await inList(rafi, 'One')).toBe(false);
    expect(await inList(nadia, 'One')).toBe(true);
  });

  it('follow-up tab: Ops replies, the thread is Ops WAITING_ON_THEM and Sales WAITING_ON_ME; the badge is unchanged', async () => {
    await say(nadia, 'Follow', 'CLIENT_MESSAGE', 'Please start');
    const badgeBefore = (await meCount(rafi)) - 1; // the Follow thread is waiting on Ops until it replies
    await say(rafi, 'Follow', 'WORK_UPDATE', 'Started, will report');
    expect(await meCount(rafi)).toBe(badgeBefore);
    const opsThem = (await list(rafi, 'WAITING_ON_THEM')) as Awaited<ReturnType<typeof list>> & { counts: { waitingOnThem: number } };
    expect(opsThem.rows.some((r) => r.projectId === projects.Follow && r.group === 'WAITING_ON_THEM')).toBe(true);
    expect(opsThem.counts.waitingOnThem).toBe(opsThem.rows.length);
    expect(await inList(rafi, 'Follow')).toBe(false);
    expect(await inList(nadia, 'Follow')).toBe(true);
    expect(await inList(nadia, 'Follow', 'WAITING_ON_THEM')).toBe(false);
  });

  it('case 2: Acknowledged takes it off my list, writes the grey line, and puts it in no Clear tab', async () => {
    await say(nadia, 'Ack', 'CLIENT_MESSAGE', 'Can you check the font?');
    const before = await meCount(rafi);
    expect((await stage(rafi, 'Ack')).turn).toMatchObject({ canAct: true, canClear: true });
    const res = await turn(rafi, 'Ack', 'ACKNOWLEDGED');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.turn.cleared).toMatchObject({ how: 'ACKNOWLEDGED', byName: 'Rafi' });
    expect(await meCount(rafi)).toBe(before - 1);
    expect(await lineOf('Ack')).toBe('✓ Acknowledged by Rafi');
    for (const who of [rafi, nadia]) {
      expect(await inList(who, 'Ack')).toBe(false);
      expect(await inList(who, 'Ack', 'CLEAR')).toBe(false);
    }
    // Only the receiver marks it; the other side cannot Acknowledge a thread that does not wait on them.
    await say(rafi, 'Ack', 'WORK_UPDATE', 'Checked, all fine');
    expect((await turn(rafi, 'Ack', 'ACKNOWLEDGED')).status).toBe(409);
  });

  it('case 3: Done does the same, with "✓ Done by" the name', async () => {
    await say(nadia, 'Done', 'CLIENT_MESSAGE', 'The client liked it');
    const before = await meCount(rafi);
    expect((await turn(rafi, 'Done', 'DONE')).status).toBe(200);
    expect(await meCount(rafi)).toBe(before - 1);
    expect(await lineOf('Done')).toBe('✓ Done by Rafi');
    for (const who of [rafi, nadia]) {
      expect(await inList(who, 'Done')).toBe(false);
      expect(await inList(who, 'Done', 'CLEAR')).toBe(false);
    }
  });

  it("case 4: Clear (either side) puts it in both sides' Clear tab for 24 h and keeps the history", async () => {
    await say(rafi, 'Clear', 'WORK_UPDATE', 'Sent the second draft');
    expect(await inList(nadia, 'Clear')).toBe(true);
    const items = await prisma.workItem.count({ where: { projectId: projects.Clear } });
    // The sender (Operation) clears a thread that waits on Sales.
    expect((await stage(rafi, 'Clear')).turn.canClear).toBe(true);
    const res = await turn(rafi, 'Clear', 'CLEAR');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await inList(nadia, 'Clear')).toBe(false);
    for (const who of [rafi, nadia]) {
      const tab = await clearTab(who);
      const row = tab.rows.find((r) => r.projectId === projects.Clear) as unknown as { cleared: { byName: string } } | undefined;
      expect(row?.cleared.byName).toBe('Rafi');
      expect(tab.counts.clear).toBe(tab.rows.length);
    }
    expect(await lineOf('Clear')).toBe('✓ Cleared by Rafi');
    expect(await prisma.workItem.count({ where: { projectId: projects.Clear } })).toBe(items);
    // A second Clear has nothing to clear.
    expect((await turn(nadia, 'Clear', 'CLEAR')).status).toBe(409);
    // After 24 h it drops off the Clear tab; the history stays.
    await prisma.threadTurn.update({ where: { projectId: projects.Clear }, data: { clearedAt: new Date(Date.now() - 25 * HOUR) } });
    for (const who of [rafi, nadia]) expect(await inList(who, 'Clear', 'CLEAR')).toBe(false);
    expect(await prisma.workItem.count({ where: { projectId: projects.Clear } })).toBe(items);
    await prisma.threadTurn.update({ where: { projectId: projects.Clear }, data: { clearedAt: new Date() } });
  });

  it("case 5: a new message after Done or Clear puts it back in the receiver's list", async () => {
    await say(nadia, 'Done', 'CLIENT_MESSAGE', 'One more thing');
    expect(await inList(rafi, 'Done')).toBe(true);
    await say(rafi, 'Clear', 'WORK_UPDATE', 'And the final files');
    expect(await inList(nadia, 'Clear')).toBe(true);
    for (const who of [rafi, nadia]) expect(await inList(who, 'Clear', 'CLEAR')).toBe(false);
  });

  it("case 6: a Client issue stays in Ops' list after a reply, Acknowledged or Done, until Resolve", async () => {
    await say(nadia, 'Issue', 'CLIENT_ISSUE', 'The header is the wrong colour');
    expect(await inList(rafi, 'Issue')).toBe(true);
    expect((await turn(rafi, 'Issue', 'ACKNOWLEDGED')).status).toBe(200);
    expect(await inList(rafi, 'Issue')).toBe(true);
    await say(nadia, 'Issue', 'CLIENT_MESSAGE', 'Any update?');
    expect((await turn(rafi, 'Issue', 'DONE')).status).toBe(200);
    expect(await inList(rafi, 'Issue')).toBe(true);
    await say(rafi, 'Issue', 'WORK_UPDATE', 'Fixed the colour');
    expect(await inList(rafi, 'Issue')).toBe(true);
    // Clear does not resolve it either.
    expect((await turn(rafi, 'Issue', 'CLEAR')).status).toBe(200);
    expect(await inList(rafi, 'Issue')).toBe(true);
    expect(await inList(rafi, 'Issue', 'CLEAR')).toBe(false);
    const issue = await prisma.ticket.findFirstOrThrow({ where: { projectId: projects.Issue, type: 'CLIENT_ISSUE', status: 'OPEN' }, select: { id: true } });
    expect((await post(rafi, `/tickets/${issue.id}/resolve`)).status).toBe(200);
    expect(await inList(rafi, 'Issue')).toBe(false);
  });

  it('case 7: reminders and held QC items never change a count; badge = dashboard = list for all four roles', async () => {
    await say(nadia, 'Count', 'CLIENT_MESSAGE', 'Question for Ops');
    await say(sumon, 'FreeA', 'WORK_UPDATE', 'Question for Sales');
    const snapshot = async () => {
      const out: number[][] = [];
      for (const who of [rafi, imran]) {
        const page = await list(who);
        const badge = (await get(who, '/work/counts')).body.data;
        const desk = (await get(who, '/work/my-desk')).body.data;
        expect(page.side).toBe('OPERATION');
        expect(badge.myTickets).toBe(page.counts.waitingOnMe);
        expect(desk.counts.waitingOnUs).toBe(page.counts.waitingOnMe);
        expect(page.rows).toHaveLength(page.counts.waitingOnMe);
        out.push([page.counts.waitingOnMe, page.counts.clear]);
      }
      for (const who of [nadia, sara]) {
        const page = await list(who);
        const badge = (await get(who, '/work/counts')).body.data;
        const desk = (await get(who, '/work/sales-desk')).body.data;
        expect(page.side).toBe('SALES');
        expect(badge.sales.requestsFromOps).toBe(page.counts.waitingOnMe);
        expect(desk.counts.requestsFromOps).toBe(page.counts.waitingOnMe);
        expect(page.rows).toHaveLength(page.counts.waitingOnMe);
        out.push([page.counts.waitingOnMe, page.counts.clear]);
      }
      return out;
    };
    const before = await snapshot();
    expect(before.every(([n]) => n > 0)).toBe(true);
    // Reminders: Client update due, No daily log, QC waiting.
    await prisma.ticket.create({ data: { projectId: projects.Count, orderId: orders.Count, type: 'CLIENT_UPDATE_DUE', ownerSide: 'SALES', profileId: profP, openedAt: new Date() } });
    await prisma.ticket.create({ data: { projectId: projects.Count, orderId: orders.Count, type: 'NO_DAILY_LOG', ownerSide: 'OPERATION', openedAt: new Date() } });
    // A Draft from an Ops member is held for QC (ADR 0072): Sales never sees or counts it.
    const held = await post(rafi, `/work/projects/${projects.Held}/items`, { kind: 'WORK_UPDATE', body: `Held draft ${tag}`, updateType: 'DRAFT' });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.data.held).toBe(true);
    expect(await snapshot()).toEqual(before);
    for (const who of [nadia, sara]) {
      for (const filter of ['WAITING_ON_ME', 'CLEAR']) {
        const body = JSON.stringify((await get(who, `/work/my-tickets?filter=${filter}`)).body);
        expect(body).not.toContain(`Held draft ${tag}`);
        expect(body).not.toContain(projects.Held);
      }
    }
  });
  it("case 8: a Manager's Mine lists only the threads of orders assigned to them; Team lists every team's", async () => {
    await say(nadia, 'MgrOwn', 'CLIENT_MESSAGE', 'Question for the Manager');
    await say(nadia, 'Count', 'CLIENT_MESSAGE', 'Another question for Ops');
    const mine = await get(mona, '/work/my-tickets?mine=1');
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.data.role).toBe('MANAGER');
    const own = (mine.body.data.rows as Row[]).map((r) => r.projectId).filter((id) => Object.values(projects).includes(id));
    expect(own).toEqual([projects.MgrOwn]);
    const team = ((await get(mona, '/work/my-tickets')).body.data.rows as Row[]).map((r) => r.projectId);
    expect(team).toEqual(expect.arrayContaining([projects.MgrOwn, projects.Count]));
  });
});
