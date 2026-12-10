import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-324: the Sales "My dashboard" (GET /work/sales-desk). A member reads only the projects of profiles they hold
// now, a Lead (Head, Deputy, a manager above) the teams they lead, nobody another team; Operation people are refused.
// Every count equals its list, and the dashboard's Sales Open tickets box equals the Requests from Operation list.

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
import { dhakaDay } from '../../src/modules/Ticket/ticket.owner';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `SD-${tag}-${name}`, fullName: name, email: `sd-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let nadia: U, rima: U, tania: U, lina: U, dipu: U, mona: U, otherLead: U, opsLead: U, opsMember: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const profiles: Record<string, string> = {};
const holdShifts: string[] = [];
let teamOne = '';
let teamTwo = '';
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
const project = async (name: string, teamId: string, profile: string) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `SD-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `sd_${tag}`, profileId: profiles[profile], clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const o = await prisma.order.create({
    data: { projectId: id, orderKey: `SD-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: teamId, opsStage: 'IN_PROGRESS', priority: 'MEDIUM' },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: o.id } });
  orders[name] = o.id;
};
type TicketType = 'REQUEST_INFO' | 'REQUEST_DELIVERY' | 'CLIENT_UPDATE_DUE' | 'CLIENT_ISSUE' | 'NO_DAILY_LOG';
const SALES_OWNED = new Set<TicketType>(['REQUEST_INFO', 'REQUEST_DELIVERY', 'CLIENT_UPDATE_DUE']);
const ticket = (name: string, type: TicketType, status: 'OPEN' | 'CLOSED' = 'OPEN') =>
  prisma.ticket.create({
    data: {
      projectId: projects[name], orderId: orders[name], type, ownerSide: SALES_OWNED.has(type) ? 'SALES' : 'OPERATION', status,
      closedAt: status === 'CLOSED' ? new Date() : null, openedAt: new Date(Date.now() - 2 * HOUR),
    },
  });

beforeAll(async () => {
  [nadia, rima, tania, lina, dipu, mona, otherLead, opsLead, opsMember, admin] = await Promise.all([
    mk('Nadia'), mk('Rima'), mk('Tania'), mk('Lina'), mk('Dipu'), mk('Mona'), mk('Otherlead'), mk('Opslead'), mk('Opsmember'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const opsTeam = await unit('Ops team', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  teamOne = await unit('Sales one', 'TEAM', salesLine);
  teamTwo = await unit('Sales two', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: nadia.id, unitId: teamOne },
      { userId: rima.id, unitId: teamOne },
      { userId: tania.id, unitId: teamOne },
      { userId: lina.id, unitId: teamOne, position: 'HEAD' },
      { userId: dipu.id, unitId: teamOne, position: 'DEPUTY' },
      { userId: mona.id, unitId: salesLine, position: 'HEAD' },
      { userId: otherLead.id, unitId: teamTwo, position: 'HEAD' },
      { userId: opsLead.id, unitId: opsTeam, position: 'HEAD' },
      { userId: opsMember.id, unitId: opsTeam },
    ],
  });
  invalidateOrgTree();
  for (const [key, team] of [['A', teamOne], ['B', teamOne], ['C', teamTwo]] as const)
    profiles[key] = (await prisma.profile.create({ data: { name: `sd_${tag}_${key}`, salesTeamId: team }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profiles.A));
  holdShifts.push(await holdProfile(prisma, rima.id, profiles.B));
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `sd ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  await project('PA', opsTeam, 'A');
  await project('PB', opsTeam, 'B');
  await project('PC', opsTeam, 'C');
  // Profile A: two tickets for Sales, one client issue with Operation, and two that never show (system Ops ticket, closed).
  await ticket('PA', 'REQUEST_INFO');
  await ticket('PA', 'REQUEST_DELIVERY');
  await ticket('PA', 'CLIENT_ISSUE');
  await ticket('PA', 'NO_DAILY_LOG');
  await ticket('PA', 'REQUEST_INFO', 'CLOSED');
  await ticket('PA', 'CLIENT_ISSUE', 'CLOSED');
  await ticket('PB', 'CLIENT_UPDATE_DUE');
  await ticket('PB', 'CLIENT_ISSUE');
  await ticket('PC', 'REQUEST_INFO');
  await ticket('PC', 'REQUEST_DELIVERY');
  await ticket('PC', 'CLIENT_ISSUE');
  // ADR 0070 §6: Requests from Operation are open threads whose turn is on Sales. The Request info on PA and PC put
  // the turn there; PB's thread waits on nobody.
  for (const name of ['PA', 'PC']) {
    await prisma.project.update({ where: { id: projects[name] }, data: { workOpen: true } });
    await prisma.threadTurn.create({ data: { projectId: projects[name], side: 'SALES', since: new Date(Date.now() - 2 * HOUR) } });
  }
  const noon = new Date(dhakaDay(new Date()).getTime() + 6 * HOUR);
  await prisma.updateMeeting.createMany({
    data: [
      { projectId: projects.PA, orderId: orders.PA, scheduledAt: noon, link: 'https://meet.example.test/pa', createdById: lina.id },
      { projectId: projects.PA, orderId: orders.PA, scheduledAt: noon, cancelledAt: new Date(), createdById: lina.id },
      { projectId: projects.PA, orderId: orders.PA, scheduledAt: new Date(noon.getTime() + 2 * DAY), createdById: lina.id },
      { projectId: projects.PB, orderId: orders.PB, scheduledAt: noon, createdById: lina.id },
      { projectId: projects.PC, orderId: orders.PC, scheduledAt: noon, createdById: otherLead.id },
    ],
  });
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id, rima.id], holdShifts);
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `SD-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: { in: Object.values(profiles) } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
type Row = { id: string; type?: string; projectId: string; link?: string | null };
const LISTS = ['requestsFromOps', 'clientUpdatesDue', 'meetingsToday', 'readyToDeliver', 'clientIssues'] as const;
type Desk = { lead: boolean; counts: Record<(typeof LISTS)[number], number> } & Record<(typeof LISTS)[number], Row[]>;
const desk = async (as: U, query = ''): Promise<Desk> => {
  const res = await get(as, `/work/sales-desk${query}`);
  expect(res.status).toBe(200);
  const d = res.body.data as Desk;
  // Every count is the length of its list, and there is a count for every list.
  expect(d.counts).toEqual(Object.fromEntries(LISTS.map((k) => [k, d[k].length])));
  return d;
};
/** The names of the projects behind every row of every list. */
const seen = (d: Desk) => {
  const name = (id: string) => Object.keys(projects).find((k) => projects[k] === id) ?? 'foreign';
  return [...new Set(LISTS.flatMap((k) => d[k].map((r) => name(r.projectId))))].sort();
};
const EMPTY = { requestsFromOps: 0, clientUpdatesDue: 0, meetingsToday: 0, readyToDeliver: 0, clientIssues: 0 };

describe('T-324 · Sales My dashboard · member', () => {
  it('sees only the items of the profile they hold now', async () => {
    const d = await desk(nadia);
    expect(d.lead).toBe(false);
    expect(seen(d)).toEqual(['PA']);
    expect(d.counts).toEqual({ requestsFromOps: 1, clientUpdatesDue: 0, meetingsToday: 1, readyToDeliver: 1, clientIssues: 1 });
    // ADR 0070 §6: one row per thread waiting on Sales (PA); Request delivery is the Ready for delivery list only.
    expect(d.requestsFromOps.map((r) => r.projectId)).toEqual([projects.PA]);
    expect(d.readyToDeliver.map((r) => r.type)).toEqual(['REQUEST_DELIVERY']);
    expect(d.clientIssues.map((r) => r.type)).toEqual(['CLIENT_ISSUE']);
    expect(d.meetingsToday[0].link).toBe('https://meet.example.test/pa');
  });

  it('sees nothing of a teammate’s profile, and nothing at all with no profile held', async () => {
    expect(seen(await desk(rima))).toEqual(['PB']);
    const none = await desk(tania);
    expect(none.counts).toEqual(EMPTY);
    expect(seen(none)).toEqual([]);
  });

  it('sees nothing after releasing the profile', async () => {
    expect((await desk(rima)).counts).toEqual({ requestsFromOps: 0, clientUpdatesDue: 1, meetingsToday: 1, readyToDeliver: 0, clientIssues: 1 });
    await prisma.profileHold.updateMany({ where: { userId: rima.id, endedAt: null }, data: { endedAt: new Date() } });
    const after = await desk(rima);
    expect(after.counts).toEqual(EMPTY);
    expect(seen(after)).toEqual([]);
  });

  it('cannot widen the answer with a team filter, not even to their own team', async () => {
    for (const q of [`?teamId=${teamOne}`, `?teamId=${teamTwo}`, '?teamId=not-a-team']) {
      const res = await get(nadia, `/work/sales-desk${q}`);
      expect(res.status).toBe(403);
      expect(res.body.data).toBeUndefined();
    }
    // Unknown parameters are ignored: still the held profile only.
    expect(seen(await desk(nadia, `?profileId=${profiles.C}&userId=${lina.id}&scope=team`))).toEqual(['PA']);
  });
});

describe('T-330 · one Sales count: box = list = badge', () => {
  type Sales = { requestsFromOps: number; clientUpdatesDue: number; readyToDeliver: number; clientIssues: number };
  const badges = async (as: U) => {
    const res = await get(as, '/work/counts');
    expect(res.status).toBe(200);
    return res.body.data as { myWork: number; meetings: number; issues: number; myTickets: number | null; sales: Sales | null };
  };
  const agree = async (as: U) => {
    const [d, c] = await Promise.all([desk(as), badges(as)]);
    expect(c.sales).toEqual({ requestsFromOps: d.requestsFromOps.length, clientUpdatesDue: d.clientUpdatesDue.length, readyToDeliver: d.readyToDeliver.length, clientIssues: d.clientIssues.length });
    // Requests from Operation never holds a Client update due reminder or a Request delivery (ADR 0070 §5).
    expect(d.requestsFromOps.every((r) => r.type !== 'CLIENT_UPDATE_DUE' && r.type !== 'REQUEST_DELIVERY')).toBe(true);
    return { d, c };
  };

  it('a member: the badge, the box and the list agree on the held profile', async () => {
    const { d, c } = await agree(nadia);
    expect(d.counts.requestsFromOps).toBe(1);
    expect(c.sales).toEqual({ requestsFromOps: 1, clientUpdatesDue: 0, readyToDeliver: 1, clientIssues: 1 });
    expect(c.myTickets).toBeNull();
  });

  it('a member who holds nothing sees 0 on every badge and every box', async () => {
    const { d, c } = await agree(tania);
    expect(d.counts).toEqual(EMPTY);
    expect(c.sales).toEqual({ requestsFromOps: 0, clientUpdatesDue: 0, readyToDeliver: 0, clientIssues: 0 });
    expect(c.myWork).toBe(0);
    expect(c.meetings).toBe(0);
    expect(c.issues).toBe(0);
  });

  it('a Lead: the team count, with Client updates due as its own number', async () => {
    // ADR 0070 §10: a Lead's waiting threads are "Mine", the free profiles of the team; A and B are held, so PA waits
    // on Nadia, not on the Lead. The other lists stay the team's.
    for (const u of [lina, dipu]) {
      const { c } = await agree(u);
      expect(c.sales).toEqual({ requestsFromOps: 0, clientUpdatesDue: 1, readyToDeliver: 1, clientIssues: 2 });
    }
    const { c } = await agree(otherLead);
    expect(c.sales).toEqual({ requestsFromOps: 1, clientUpdatesDue: 0, readyToDeliver: 1, clientIssues: 1 });
  });

  it('Operation people have no Sales count', async () => {
    for (const u of [opsLead, opsMember]) expect((await badges(u)).sales).toBeNull();
  });
});

describe('T-324 · Sales My dashboard · Lead', () => {
  it('a Head and a Deputy see every project of their team and none of another team', async () => {
    for (const u of [lina, dipu]) {
      const d = await desk(u);
      expect(d.lead).toBe(true);
      expect(seen(d)).toEqual(['PA', 'PB']);
      // Mine holds no waiting thread (A and B are held); the Team view has PA.
      expect(d.counts).toEqual({ requestsFromOps: 0, clientUpdatesDue: 1, meetingsToday: 2, readyToDeliver: 1, clientIssues: 2 });
      expect((await desk(u, `?teamId=${teamOne}`)).requestsFromOps.map((r) => r.projectId)).toEqual([projects.PA]);
    }
  });

  it('another team’s Lead sees nothing of this team', async () => {
    const d = await desk(otherLead);
    expect(seen(d)).toEqual(['PC']);
    expect(d.counts).toEqual({ requestsFromOps: 1, clientUpdatesDue: 0, meetingsToday: 1, readyToDeliver: 1, clientIssues: 1 });
    const res = await get(otherLead, `/work/sales-desk?teamId=${teamOne}`);
    expect(res.status).toBe(403);
    expect(res.body.data).toBeUndefined();
    expect((await get(lina, `/work/sales-desk?teamId=${teamTwo}`)).status).toBe(403);
  });

  it('a Sales manager above sees every team under them, and one team when asked', async () => {
    expect(seen(await desk(mona))).toEqual(['PA', 'PB', 'PC']);
    expect(seen(await desk(mona, `?teamId=${teamOne}`))).toEqual(['PA', 'PB']);
    expect(seen(await desk(mona, `?teamId=${teamTwo}`))).toEqual(['PC']);
    expect(seen(await desk(lina, `?teamId=${teamOne}`))).toEqual(['PA', 'PB']);
  });

  it('the dashboard’s Sales Open tickets box equals the Requests from Operation list of that team', async () => {
    type Team = { teamId: string; openTickets: number };
    const board = await get(mona, '/work/dashboard');
    expect(board.status).toBe(200);
    const teams = board.body.data.teams as Team[];
    for (const [team, n] of [[teamOne, 1], [teamTwo, 1]] as const) {
      const list = (await desk(mona, `?teamId=${team}`)).requestsFromOps;
      expect(list.length).toBe(n);
      expect(teams.find((t) => t.teamId === team)?.openTickets).toBe(n);
    }
    // Tickets are not counted (client issues, system tickets, Request delivery): one per thread waiting on Sales.
    expect(board.body.data.totals.openTickets).toBe(2);
    const own = (await get(lina, '/work/dashboard')).body.data.teams as Team[];
    // The box is the Team view, not the Lead's own "Mine" list.
    expect(own.map((t) => t.openTickets)).toEqual([(await desk(lina, `?teamId=${teamOne}`)).requestsFromOps.length]);
  });
});

describe('T-324 · Sales My dashboard · who is refused', () => {
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/work/sales-desk')).status).toBe(401);
  });

  it('refuses Operation people and an account in no Sales team', async () => {
    for (const u of [opsLead, opsMember, admin]) {
      const res = await get(u, '/work/sales-desk');
      expect(res.status).toBe(403);
      expect(res.body.data).toBeUndefined();
    }
  });

  it('the access answer carries the same check as the route', async () => {
    const flag = async (u: U) => (await get(u, '/auth/me/access')).body.data.capabilities.canSeeSalesDesk;
    for (const u of [nadia, tania, lina, mona]) expect(await flag(u)).toBe(true);
    for (const u of [opsLead, opsMember, admin]) expect(await flag(u)).toBe(false);
  });
});
