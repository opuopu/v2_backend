import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-326 / ADR 0068: the My tickets list (scope by role, filters, order), the thread header fields on work-stage, the
// Daily log edit window, and a Meeting sent from Operation. Since T-333 / ADR 0070 the list has one row per project
// thread (the row id is the project), counted by whose turn it is; reminders (No daily log, QC waiting, Request info
// rows) are never counted, and only open threads (workOpen) are in scope.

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

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MT-${tag}-${name}`, fullName: name, email: `mt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let mona: U, imran: U, rakib: U, sumon: U, tania: U, babu: U, otherMgr: U, nadia: U, nobody: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const tickets: Record<string, string> = {};
let crafters = '';
let pixel = '';
let sourceId = '';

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
const project = async (name: string, teamId: string, workOpen = true, activityHoursAgo = 10) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `MT-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `mt_${tag}`, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen, workActivityAt: new Date(Date.now() - activityHoursAgo * HOUR),
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  return id;
};
type Stage = 'TODO' | 'IN_PROGRESS' | 'QC';
const order = async (key: string, projectName: string, teamId: string, o: { assigneeId: string | null; opsStage: Stage; deadlineAt: Date; internalDeadlineAt?: Date }) => {
  const id = (
    await prisma.order.create({
      data: {
        projectId: projects[projectName], orderKey: `MT-${tag}-${key}`, orderNumber: key, kamStatus: 'WIP', deliveredByTeamId: teamId, assigneeId: o.assigneeId,
        assignedAt: new Date(Date.now() - DAY), opsStage: o.opsStage, priority: 'MEDIUM', deadlineAt: o.deadlineAt, internalDeadlineAt: o.internalDeadlineAt ?? null, lastLogAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  orders[key] = id;
  await prisma.project.update({ where: { id: projects[projectName] }, data: { currentOrderId: id } });
  return id;
};
type TType = 'NO_DAILY_LOG' | 'QC_WAITING' | 'REQUEST_INFO' | 'CLIENT_ISSUE';
const ticket = async (key: string, projectName: string, orderKey: string, type: TType, hoursAgo: number, itemId?: string) => {
  const t = await prisma.ticket.create({
    data: {
      projectId: projects[projectName], orderId: orders[orderKey], type, ownerSide: type === 'REQUEST_INFO' ? 'SALES' : 'OPERATION',
      openedAt: new Date(Date.now() - hoursAgo * HOUR), ...(itemId ? { itemId } : {}),
    },
    select: { id: true },
  });
  tickets[key] = t.id;
};
let issueItem = '';
let infoItem = '';
/** The thread's turn (ADR 0070 §1): which side it waits on, since when, and its latest post. */
const turn = (projectName: string, side: 'OPERATION' | 'SALES', hoursAgo: number, latestItemId?: string) =>
  prisma.threadTurn.create({
    data: { projectId: projects[projectName], side, since: new Date(Date.now() - hoursAgo * HOUR), activityAt: new Date(Date.now() - hoursAgo * HOUR), latestItemId: latestItemId ?? null },
  });

beforeAll(async () => {
  [mona, imran, rakib, sumon, tania, babu, otherMgr, nadia, nobody, admin] = await Promise.all([
    mk('Mona'), mk('Imran'), mk('Rakib'), mk('Sumon'), mk('Tania'), mk('Babu'), mk('Othermgr'), mk('Nadia'), mk('Nobody'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const opsDept = await dept('OPERATION');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', opsDept);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  pixel = await unit('Pixel', 'TEAM', opsLine);
  const otherLine = await unit('Other line', 'SERVICE_LINE', opsDept);
  await unit('Other team', 'TEAM', otherLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const salesTeam = await unit('Sales Team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: rakib.id, unitId: crafters },
      { userId: sumon.id, unitId: crafters },
      { userId: tania.id, unitId: pixel, position: 'HEAD' },
      { userId: babu.id, unitId: pixel },
      { userId: otherMgr.id, unitId: otherLine, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mt ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const now = Date.now();
  await project('One', crafters, true, 1);
  await order('A', 'One', crafters, { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + 5 * DAY) });
  await project('Late', crafters);
  // The internal deadline passed three days ago; the sheet deadline is still ahead.
  await order('L', 'Late', crafters, { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + DAY), internalDeadlineAt: new Date(now - 2.5 * DAY) });
  await project('Sum', crafters);
  await order('S', 'Sum', crafters, { assigneeId: sumon.id, opsStage: 'QC', deadlineAt: new Date(now + 6 * DAY) });
  await project('Pix', pixel);
  await order('P', 'Pix', pixel, { assigneeId: babu.id, opsStage: 'TODO', deadlineAt: new Date(now + 6 * DAY) });
  issueItem = (
    await prisma.workItem.create({
      data: { projectId: projects.One, orderId: orders.A, kind: 'CLIENT_ISSUE', fromSide: 'SALES', body: 'Client is unhappy with the menu', status: 'NEW', createdById: nadia.id, createdAt: new Date(now - 20 * HOUR) },
      select: { id: true },
    })
  ).id;
  await ticket('aLog', 'One', 'A', 'NO_DAILY_LOG', 2);
  await ticket('aIssue', 'One', 'A', 'CLIENT_ISSUE', 20, issueItem);
  await ticket('aInfo', 'One', 'A', 'REQUEST_INFO', 3);
  await ticket('lIssue', 'Late', 'L', 'CLIENT_ISSUE', 1);
  await ticket('sQc', 'Sum', 'S', 'QC_WAITING', 4);
  await ticket('sLog', 'Sum', 'S', 'NO_DAILY_LOG', 5);
  await ticket('pIssue', 'Pix', 'P', 'CLIENT_ISSUE', 6);
  // Rakib's thread waiting on Sales, his thread with nothing waiting, and his closed thread.
  await project('Info', crafters);
  await order('I', 'Info', crafters, { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + 4 * DAY) });
  await project('Clear', crafters);
  await order('C', 'Clear', crafters, { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + 4 * DAY) });
  await project('Shut', crafters, false);
  await order('X', 'Shut', crafters, { assigneeId: rakib.id, opsStage: 'IN_PROGRESS', deadlineAt: new Date(now + 4 * DAY) });
  // A thread of the team whose order nobody has yet: a Lead's own (mine=1).
  await project('Free', crafters);
  await order('F', 'Free', crafters, { assigneeId: null, opsStage: 'TODO', deadlineAt: new Date(now + 4 * DAY) });
  infoItem = (
    await prisma.workItem.create({
      data: { projectId: projects.Info, orderId: orders.I, kind: 'ASK_FEEDBACK', fromSide: 'OPERATION', body: 'Which logo?', status: 'NEW', createdById: rakib.id, createdAt: new Date(now - 7 * HOUR) },
      select: { id: true },
    })
  ).id;
  // One waits on Operation through its open Client issue; Late and Sum through their turn; Info waits on Sales.
  await turn('Late', 'OPERATION', 3);
  await turn('Sum', 'OPERATION', 4);
  await turn('Info', 'SALES', 7, infoItem);
  await turn('Shut', 'OPERATION', 2);
  await turn('Free', 'OPERATION', 8);
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ticketIds, ...Object.values(orders)] } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
type Row = { id: string; bucket: string; late: boolean; assignee: { id: string; name: string } | null; team: { id: string; name: string } | null; itemId: string | null; lastMessage: { text: string } | null; stage: string };
const idsOf = (rows: Row[]) => rows.map((r) => r.id);

describe('T-326 · My tickets list: scope', () => {
  it('gives a Member only the threads of their own orders, equal to the badge', async () => {
    const res = await get(rakib, '/work/my-tickets');
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.role).toBe('MEMBER');
    expect(d.filter).toBe('WAITING_ON_ME');
    // One (open Client issue) and Late (turn on Operation). Not Sumon's order, not the other team, not the closed
    // thread, and the reminders on One (No daily log) count nothing of their own.
    expect(idsOf(d.rows).sort()).toEqual([projects.One, projects.Late].sort());
    // T-339 / ADR 0073: only what waits on me, plus the Clear tab's count.
    // T-339 follow-up (ADR 0073 §6): Waiting on them (Info waits on Sales) is a third chip, not in the badge.
    // ADR 0085: no Clear count; Projects and Archived counts instead.
    expect(d.counts).toMatchObject({ waitingOnMe: 2, waitingOnThem: 1, archived: 0 });
    expect(d.counts.projects).toBeGreaterThanOrEqual(3);
    const badge = (await get(rakib, '/work/counts')).body.data;
    expect(badge).toMatchObject({ myTickets: d.counts.waitingOnMe });
    expect((d.rows as Row[]).every((r) => r.assignee?.id === rakib.id)).toBe(true);
    // A Member has no team filter, even for their own team.
    expect((await get(rakib, `/work/my-tickets?teamId=${crafters}`)).status).toBe(403);
  });

  it('gives a Lead the team threads with the assignee, and nothing of another team', async () => {
    const d = (await get(imran, '/work/my-tickets')).body.data;
    expect(d.role).toBe('LEAD');
    // The team's threads waiting on Operation (Info waits on Sales, Clear on nobody).
    expect(idsOf(d.rows).sort()).toEqual([projects.One, projects.Late, projects.Sum, projects.Free].sort());
    const byId = new Map((d.rows as Row[]).map((r) => [r.id, r]));
    expect(byId.get(projects.Sum)?.assignee?.name).toBe('Sumon');
    expect(byId.get(projects.One)?.assignee?.name).toBe('Rakib');
    expect(byId.get(projects.Free)?.assignee).toBeNull();
    expect(d.counts.waitingOnMe).toBe(4);
    expect(idsOf((await get(imran, `/work/my-tickets?teamId=${crafters}`)).body.data.rows)).toHaveLength(4);
    expect((await get(imran, `/work/my-tickets?teamId=${pixel}`)).status).toBe(403);
    expect((await get(imran, '/work/my-tickets?teamId=not-a-team')).status).toBe(403);
    // The other team's Lead sees only their own team.
    expect(idsOf((await get(tania, '/work/my-tickets')).body.data.rows)).toEqual([projects.Pix]);
  });

  it("gives a Manager every team of the line, with the team name and a team filter", async () => {
    const d = (await get(mona, '/work/my-tickets')).body.data;
    expect(d.role).toBe('MANAGER');
    expect(d.counts.waitingOnMe).toBe(5);
    expect((d.teams as { id: string }[]).map((t) => t.id).sort()).toEqual([crafters, pixel].sort());
    const pix = (d.rows as Row[]).find((r) => r.id === projects.Pix);
    expect(pix?.team).toEqual({ id: pixel, name: `Pixel ${tag}` });
    const narrowed = (await get(mona, `/work/my-tickets?teamId=${pixel}`)).body.data;
    expect(idsOf(narrowed.rows)).toEqual([projects.Pix]);
    expect(narrowed.counts.waitingOnMe).toBe(1);
    // A Manager of another line has none of these, and cannot ask for these teams.
    const other = (await get(otherMgr, '/work/my-tickets')).body.data;
    expect(idsOf(other.rows).filter((id: string) => Object.values(projects).includes(id))).toEqual([]);
    expect((await get(otherMgr, `/work/my-tickets?teamId=${crafters}`)).status).toBe(403);
  });

  it('T-329: the dashboard block number is the badge and the page number for Member, Lead and Manager', async () => {
    for (const who of [rakib, imran, mona]) {
      const page = (await get(who, '/work/my-tickets')).body.data;
      const badge = (await get(who, '/work/counts')).body.data;
      expect(badge.myTickets).toBe(page.counts.waitingOnMe);
      expect(page.rows).toHaveLength(page.counts.waitingOnMe);
    }
  });

  it('T-329: mine=1 narrows a Lead to their own orders and unassigned ones, and changes nothing for others', async () => {
    const mine = (await get(imran, '/work/my-tickets?mine=1')).body.data;
    // Imran owns no order here: only the thread whose order nobody has yet is his to act on.
    expect(idsOf(mine.rows)).toEqual([projects.Free]);
    expect(mine.counts.waitingOnMe).toBe(1);
    expect(idsOf((await get(rakib, '/work/my-tickets?mine=1')).body.data.rows).sort()).toEqual(idsOf((await get(rakib, '/work/my-tickets')).body.data.rows).sort());
    expect((await get(imran, '/work/my-tickets?mine=2')).status).toBe(400);
  });

  it('gives Sales their own list (ADR 0070 §9 one list), and refuses everyone else and a caller who is not logged in', async () => {
    // Nadia holds no profile, so her Sales list is empty; none of these Operation threads are in it.
    const sales = await get(nadia, '/work/my-tickets');
    expect(sales.status).toBe(200);
    expect(sales.body.data).toMatchObject({ side: 'SALES', role: 'MEMBER', rows: [] });
    expect((await get(nobody, '/work/my-tickets')).status).toBe(403);
    expect((await request(app).get('/api/v1/work/my-tickets')).status).toBe(401);
  });
});

describe('ADR 0079 · My tickets list: pages', () => {
  it('gives the rows a page at a time, the counts for the whole list', async () => {
    const all = (await get(imran, '/work/my-tickets')).body.data;
    expect(all).toMatchObject({ page: 1, total: 4, hasMore: false });
    const p1 = (await get(imran, '/work/my-tickets?limit=3')).body.data;
    const p2 = (await get(imran, '/work/my-tickets?limit=3&page=2')).body.data;
    expect(p1).toMatchObject({ page: 1, total: 4, hasMore: true });
    expect(p2).toMatchObject({ page: 2, total: 4, hasMore: false });
    expect(p1.rows).toHaveLength(3);
    expect(p2.rows).toHaveLength(1);
    // Same order as one page, nothing twice, and the counts do not shrink with the page.
    expect([...idsOf(p1.rows), ...idsOf(p2.rows)]).toEqual(idsOf(all.rows));
    expect(p2.counts).toEqual(all.counts);
    expect((await get(imran, '/work/my-tickets?limit=101')).status).toBe(400);
    expect((await get(imran, '/work/my-tickets?page=0')).status).toBe(400);
  });
});

describe('T-326 · My tickets list: filters and order', () => {
  it('filters Projects, Waiting on me, Waiting on them and Archived, and rejects any other filter (ADR 0073, 0085)', async () => {
    expect(idsOf((await get(imran, '/work/my-tickets?filter=WAITING_ON_ME')).body.data.rows).sort()).toEqual([projects.One, projects.Late, projects.Sum, projects.Free].sort());
    // ADR 0085: Projects holds every thread of the scope, the waiting ones included; the Clear tab is gone.
    const projectIds = idsOf((await get(imran, '/work/my-tickets?filter=PROJECTS')).body.data.rows);
    for (const id of [projects.One, projects.Late, projects.Sum, projects.Free, projects.Info]) expect(projectIds).toContain(id);
    expect((await get(imran, '/work/my-tickets?filter=ARCHIVED')).body.data.rows).toEqual([]);
    expect((await get(imran, '/work/my-tickets?filter=CLEAR')).status).toBe(400);
    // ADR 0070 §9: Late and QC are no longer list filters; ADR 0073: nor Waiting on them and All.
    // T-339 follow-up (ADR 0073): Waiting on them is a filter again (threads whose turn is on Sales).
    expect(idsOf((await get(imran, '/work/my-tickets?filter=WAITING_ON_THEM')).body.data.rows)).toEqual([projects.Info]);
    for (const f of ['LATE', 'QC', 'EVERYTHING', 'ALL', 'WAITING_ON_SALES']) expect((await get(imran, `/work/my-tickets?filter=${f}`)).status).toBe(400);
  });

  it('sorts Waiting on me latest activity first, with the row details', async () => {
    const rows = (await get(rakib, '/work/my-tickets')).body.data.rows as (Row & { group: string; type: string })[];
    expect(idsOf(rows)).toEqual([projects.One, projects.Late]);
    expect(rows.map((r) => r.group)).toEqual(['WAITING_ON_ME', 'WAITING_ON_ME']);
    expect(rows[0]).toMatchObject({ type: 'CLIENT_ISSUE', itemId: issueItem, bucket: 'WAITING_ON_US', stage: 'IN_PROGRESS', late: false });
    expect(rows[0].lastMessage?.text).toBe('Client is unhappy with the menu');
    expect(rows[1].late).toBe(true);
  });
});

describe('T-326 · thread header fields', () => {
  it('says late by days from the internal deadline, names the Lead and points at the waiting message', async () => {
    const late = (await get(rakib, `/work/projects/${projects.Late}/work-stage`)).body.data;
    expect(late.workStage).toMatchObject({ late: true, lateDays: 3, lead: { id: imran.id, name: 'Imran' } });
    expect(late).toMatchObject({ waitingOnUs: 1, waitingOnSales: 0, canQc: false, canSubmitQc: true });
    const one = (await get(rakib, `/work/projects/${projects.One}/work-stage`)).body.data;
    expect(one.workStage).toMatchObject({ late: false, lateDays: 0 });
    expect(one.firstTicketItem).toEqual({ waitingOnUs: issueItem, waitingOnSales: null });
    const info = (await get(rakib, `/work/projects/${projects.Info}/work-stage`)).body.data;
    expect(info).toMatchObject({ waitingOnUs: 0, waitingOnSales: 1, firstTicketItem: { waitingOnUs: null, waitingOnSales: infoItem } });
    // The header numbers are the list's numbers for that thread.
    const list = (await get(rakib, '/work/my-tickets')).body.data.rows as (Row & { orderId: string })[];
    for (const h of [one, info]) expect(list.filter((r) => r.orderId === h.orderId && r.bucket === 'WAITING_ON_US')).toHaveLength(h.waitingOnUs);
    expect((await get(imran, `/work/projects/${projects.One}/work-stage`)).body.data).toMatchObject({ canQc: true, canSubmitQc: false });
  });
});

describe('T-326 · Daily log edit and Meeting from Operation', () => {
  it('lets only the author edit a Daily log, for 15 minutes, and never cancel it', async () => {
    const sent = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'DAILY_LOG', body: 'Built the header', progress: 20, orderId: orders.A });
    expect(sent.status).toBe(200);
    const itemId = sent.body.data.itemId as string;
    const mine = sent.body.data.items.find((i: { id: string }) => i.id === itemId);
    expect(mine).toMatchObject({ canCancel: false, canEdit: true });

    // Another member of the team, the Lead and Sales cannot edit it.
    // A member who is not on the project cannot even see the item.
    expect((await post(sumon, `/work/items/${itemId}/edit`, { body: 'Hijacked', progress: 90 })).status).toBe(404);
    expect((await post(imran, `/work/items/${itemId}/edit`, { body: 'Hijacked', progress: 90 })).status).toBe(403);
    expect([403, 404]).toContain((await post(nadia, `/work/items/${itemId}/edit`, { body: 'Hijacked', progress: 90 })).status);
    expect((await post(rakib, `/work/items/${itemId}/edit`, { body: '   ', progress: 40 })).status).toBe(400);
    expect((await post(rakib, `/work/items/${itemId}/edit`, { body: 'Built the header and footer', progress: 45 })).status).toBe(400);

    const ok = await post(rakib, `/work/items/${itemId}/edit`, { body: 'Built the header and <b>footer</b>', progress: 40 });
    expect(ok.status).toBe(200);
    const row = await prisma.workItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(row).toMatchObject({ body: 'Built the header and footer', progress: 40 });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orders.A } })).progress).toBe(40);

    expect((await post(rakib, `/work/items/${itemId}/cancel`)).status).toBe(409);
    // ADR 0079: other messages are edited by their author for 24 hours (tests/work/message-edit-delete.test.ts); never by someone else.
    expect((await post(rakib, `/work/items/${issueItem}/edit`, { body: 'Changed my mind', progress: 0 })).status).not.toBe(200);

    await prisma.workItem.update({ where: { id: itemId }, data: { createdAt: new Date(Date.now() - 16 * 60_000) } });
    const late = await post(rakib, `/work/items/${itemId}/edit`, { body: 'Too late now', progress: 60 });
    expect(late.status).toBe(409);
    expect((await prisma.workItem.findUniqueOrThrow({ where: { id: itemId } })).body).toBe('Built the header and footer');
  });

  it('lets Operation send a Meeting; a member Delivery is held for QC (T-338)', async () => {
    const at = new Date(Date.now() + 2 * HOUR).toISOString();
    const res = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'MEETING', body: 'Walk through the build', meeting: { scheduledAt: at } });
    expect(res.status).toBe(200);
    expect(res.body.data.side).toBe('OPERATION');
    // T-338 / ADR 0072 (amends ADR 0068 §5): a member's Delivery no longer gets 403; it is held for QC.
    const delivery = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'WORK_UPDATE', body: 'Final files', updateType: 'DELIVERY' });
    expect(delivery.status, JSON.stringify(delivery.body)).toBe(200);
    expect(delivery.body.data.held).toBe(true);
  });
});

describe('ADR 0079: edit and delete a message', () => {
  it('the author edits a Request info for 24 hours; it shows Edited; nobody else may', async () => {
    const res = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'ASK_FEEDBACK', body: 'Which logo should we use?', orderId: orders.A });
    expect(res.status).toBe(200);
    const id = res.body.data.itemId as string;
    expect((await post(sumon, `/work/items/${id}/edit`, { body: 'Hijacked' })).status).not.toBe(200);
    const ok = await post(rakib, `/work/items/${id}/edit`, { body: 'Which <b>logo</b> and colour should we use?' });
    expect(ok.status).toBe(200);
    const row = await prisma.workItem.findUniqueOrThrow({ where: { id } });
    expect(row.body).toBe('Which logo and colour should we use?');
    expect(row.editedAt).not.toBeNull();
    const item = (ok.body.data.items as { id: string; canEdit: boolean; canCancel: boolean; editedAt: string | null }[]).find((i) => i.id === id)!;
    expect(item).toMatchObject({ canEdit: true, canCancel: true });
    expect(item.editedAt).not.toBeNull();
    expect((await post(rakib, `/work/items/${id}/edit`, { body: '   ' })).status).toBe(400);
    await prisma.workItem.update({ where: { id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
    expect((await post(rakib, `/work/items/${id}/edit`, { body: 'Too late' })).status).toBe(409);
  });

  it('the author deletes it after the other side acted; its ticket closes and it leaves the thread', async () => {
    const res = await post(rakib, `/work/projects/${projects.One}/items`, { kind: 'ASK_FEEDBACK', body: 'Need the hosting login', orderId: orders.A });
    const id = res.body.data.itemId as string;
    await prisma.workItem.update({ where: { id }, data: { status: 'ACKNOWLEDGED' } });
    const opened = await prisma.ticket.findMany({ where: { itemId: id, status: 'OPEN' }, select: { id: true } });
    expect((await post(sumon, `/work/items/${id}/cancel`)).status).not.toBe(200);
    const del = await post(rakib, `/work/items/${id}/cancel`);
    expect(del.status).toBe(200);
    expect((del.body.data.items as { id: string }[]).some((i) => i.id === id)).toBe(false);
    if (opened.length) expect(await prisma.ticket.count({ where: { itemId: id, status: 'OPEN' } })).toBe(0);
    expect((await post(rakib, `/work/items/${id}/cancel`)).status).toBe(409);
  });

  it('never deletes a Draft or Delivery waiting in QC', async () => {
    const id = (
      await prisma.workItem.create({
        data: { projectId: projects.One, orderId: orders.A, kind: 'WORK_UPDATE', updateType: 'DRAFT', fromSide: 'OPERATION', body: 'Draft for QC', qcState: 'PENDING', createdById: rakib.id },
        select: { id: true },
      })
    ).id;
    const r = await post(rakib, `/work/items/${id}/cancel`);
    expect([403, 404, 409]).toContain(r.status);
    expect((await prisma.workItem.findUniqueOrThrow({ where: { id } })).cancelledAt).toBeNull();
  });
});
