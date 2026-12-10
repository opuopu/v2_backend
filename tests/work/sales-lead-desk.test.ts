import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-332 / ADR 0069 §2 and §5: the Sales Lead's team dashboard (GET /work/sales-lead-desk), the cover fields of
// GET /shifts/live (waiting on Sales for everyone, more for a Lead), and the 30-minute notice for a free profile with
// threads waiting. Every box equals its list; a Lead reads only the teams they lead; a member gets numbers only; the
// notice is sent once per free spell.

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
import { needsSomeoneAlerts } from '../../src/modules/Shift/shiftAuto.service';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `SL-${tag}-${name}`, fullName: name, email: `sl-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
let lina: U, nadia: U, rima: U, otherLead: U, opsLead: U, admin: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
const profiles: Record<string, string> = {};
const holdShifts: string[] = [];
let teamOne = '';
let teamTwo = '';
let salesLine = '';
let sourceId = '';
let stationId = '';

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
type Stage = 'IN_PROGRESS' | 'DELIVERY_REQUESTED' | 'DELIVERED';
const project = async (name: string, teamId: string, profile: string, o: { stage?: Stage; deadlineAt?: Date; workOpen?: boolean } = {}) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `SL-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `sl_${tag}_${profile}`, profileId: profiles[profile], clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: o.workOpen ?? true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: { projectId: id, orderKey: `SL-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: teamId, opsStage: o.stage ?? 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: o.deadlineAt ?? null },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
};
type TicketType = 'REQUEST_INFO' | 'REQUEST_DELIVERY' | 'CLIENT_UPDATE_DUE' | 'CLIENT_ISSUE';
const ticket = (name: string, profile: string, type: TicketType, hoursAgo: number) =>
  prisma.ticket.create({
    data: {
      projectId: projects[name], orderId: orders[name], type, status: 'OPEN', openedAt: new Date(Date.now() - hoursAgo * HOUR),
      ownerSide: type === 'CLIENT_ISSUE' ? 'OPERATION' : 'SALES', profileId: type === 'CLIENT_ISSUE' ? null : profiles[profile],
    },
  });

beforeAll(async () => {
  [lina, nadia, rima, otherLead, opsLead, admin] = await Promise.all([mk('Lina'), mk('Nadia'), mk('Rima'), mk('Otherlead'), mk('Opslead'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const opsTeam = await unit('Ops team', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  teamOne = await unit('Sales one', 'TEAM', salesLine);
  teamTwo = await unit('Sales two', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: lina.id, unitId: teamOne, position: 'HEAD' },
      { userId: nadia.id, unitId: teamOne },
      { userId: rima.id, unitId: teamOne },
      { userId: otherLead.id, unitId: teamTwo, position: 'HEAD' },
      { userId: opsLead.id, unitId: opsTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  stationId = (await prisma.profileStation.create({ data: { salesTeamId: teamOne, name: `Station ${tag}`, category: 'x' }, select: { id: true } })).id;
  // A held (station) · B free with an open project (station) · T free with only an open ticket · I free, nothing open · C the other team.
  for (const [key, team, station] of [['A', teamOne, true], ['B', teamOne, true], ['T', teamOne, false], ['I', teamOne, false], ['C', teamTwo, false]] as const)
    profiles[key] = (await prisma.profile.create({ data: { name: `sl_${tag}_${key}`, salesTeamId: team, stationId: station ? stationId : null }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `sl ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  const yesterday = new Date(Date.now() - 24 * HOUR);
  await project('PA', opsTeam, 'A', { deadlineAt: yesterday });
  await project('PD', opsTeam, 'A', { stage: 'DELIVERED', deadlineAt: yesterday });
  await project('PB', opsTeam, 'B', { stage: 'DELIVERY_REQUESTED' });
  await project('PT', opsTeam, 'T', { workOpen: false });
  await project('PC', opsTeam, 'C', { deadlineAt: yesterday });
  await ticket('PA', 'A', 'REQUEST_INFO', 13);
  await ticket('PA', 'A', 'REQUEST_INFO', 2);
  await ticket('PA', 'A', 'CLIENT_UPDATE_DUE', 30);
  await ticket('PA', 'A', 'REQUEST_DELIVERY', 30);
  await ticket('PA', 'A', 'CLIENT_ISSUE', 30);
  await ticket('PT', 'T', 'REQUEST_INFO', 1);
  await ticket('PC', 'C', 'REQUEST_INFO', 13);
  await ticket('PC', 'C', 'CLIENT_UPDATE_DUE', 13);
  await prisma.workEvent.createMany({
    data: [
      { projectId: projects.PD, orderId: orders.PD, type: 'STAGE_CHANGED', meta: { from: 'DELIVERY_REQUESTED', to: 'DELIVERED' } },
      { projectId: projects.PD, orderId: orders.PD, type: 'STAGE_CHANGED', meta: { from: 'DELIVERY_REQUESTED', to: 'DELIVERED' }, createdAt: new Date(Date.now() - 3 * 24 * HOUR) },
      { projectId: projects.PA, orderId: orders.PA, type: 'STAGE_CHANGED', meta: { from: 'TODO', to: 'IN_PROGRESS' } },
    ],
  });
  const issue = (name: string, riskLevel: 'HIGH' | 'LOW', status: 'OPEN' | 'RESOLVED') =>
    prisma.issueEntry.create({ data: { orderNumber: `SL-${tag}-${name}`, projectId: projects[name], clientName: `Client ${tag}`, summary: 's', riskLevel, status, serviceLineId: salesLine, createdById: lina.id } });
  await issue('PA', 'HIGH', 'OPEN');
  await issue('PD', 'HIGH', 'OPEN'); // the same client: counted once
  await issue('PB', 'LOW', 'OPEN');
  await issue('PB', 'HIGH', 'RESOLVED');
  // Nadia holds A. Rima held B until 40 minutes ago.
  holdShifts.push(await holdProfile(prisma, nadia.id, profiles.A));
  holdShifts.push(await holdProfile(prisma, rima.id, profiles.B));
  await prisma.profileHold.updateMany({ where: { userId: rima.id, profileId: profiles.B }, data: { endedAt: new Date(Date.now() - 40 * 60_000), endedReason: 'END_SHIFT' } });
  await prisma.profileAllow.create({ data: { profileId: profiles.A, userId: nadia.id, addedById: lina.id } });
  // B waits on Sales too: one thread with two tickets (counted once) opened 15 and 14 hours ago.
  await ticket('PB', 'B', 'REQUEST_INFO', 15);
  await ticket('PB', 'B', 'REQUEST_DELIVERY', 14);
  // ADR 0070 §6: what waits on Sales is the thread, not the ticket. The turn moved to Sales with the oldest unanswered
  // Operation message: PA 30 h ago, PB 15 h, PC 13 h, PT 1 h (its Request info reopened the closed thread).
  for (const [name, hoursAgo] of [['PA', 30], ['PB', 15], ['PC', 13], ['PT', 1]] as const) {
    await prisma.project.update({ where: { id: projects[name] }, data: { workOpen: true } });
    await prisma.threadTurn.create({ data: { projectId: projects[name], side: 'SALES', since: new Date(Date.now() - hoursAgo * HOUR) } });
  }
});

afterAll(async () => {
  const ids = Object.values(projects);
  const profileIds = Object.values(profiles);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `SL-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  for (const p of profileIds) await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: `needs-someone:${p}:` } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.profileAllow.deleteMany({ where: { profileId: { in: profileIds } } });
  await dropHolds(prisma, [nadia.id, rima.id], holdShifts);
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.profileStation.deleteMany({ where: { id: stationId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const BOXES = ['freeWithOpenWork', 'opsRequestsOver12h', 'clientUpdatesDue', 'lateOrders', 'proofPending', 'deliveredToday'] as const;
type Box = (typeof BOXES)[number];
type Row = { id?: string; profileId?: string; projectId?: string; name?: string; type?: string; freeSince?: string | null; openProjects?: number; openTickets?: number; waiting?: number; oldestWaitAt?: string | null };
type StationRow = { stationId: string | null; profiles: number; holdersOnShift: number; updatesDue: number; opsRequests: number; opsRequestsOver12h: number; highRiskClients: number };
type Desk = { teams: { teamId: string }[]; counts: Record<Box, number>; stations: StationRow[] } & Record<Box, Row[]>;
const desk = async (as: U, query = ''): Promise<Desk> => {
  const res = await get(as, `/work/sales-lead-desk${query}`);
  expect(res.status).toBe(200);
  const d = res.body.data as Desk;
  // Every box is the length of its list, and there is a box for every list.
  expect(d.counts).toEqual(Object.fromEntries(BOXES.map((k) => [k, d[k].length])));
  return d;
};
const projectName = (id?: string) => Object.keys(projects).find((k) => projects[k] === id) ?? 'foreign';
const profileKey = (id?: string) => Object.keys(profiles).find((k) => profiles[k] === id) ?? 'foreign';

describe('T-332 · Sales Lead team dashboard', () => {
  it('gives the Lead the six boxes of their team, each equal to its list', async () => {
    const d = await desk(lina);
    expect(d.teams.map((t) => t.teamId)).toEqual([teamOne]);
    expect(d.counts).toEqual({ freeWithOpenWork: 2, opsRequestsOver12h: 2, clientUpdatesDue: 1, lateOrders: 1, proofPending: 1, deliveredToday: 1 });
    // T-334: the board's Needs someone rule (threads waiting on Sales), oldest wait first: B (15 h) then T (1 h).
    expect(d.freeWithOpenWork.map((r) => profileKey(r.profileId))).toEqual(['B', 'T']);
    expect(d.freeWithOpenWork[0]).toMatchObject({ openProjects: 1, openTickets: 2, waiting: 1 });
    expect(Date.now() - Date.parse(d.freeWithOpenWork[0].oldestWaitAt as string)).toBeGreaterThanOrEqual(15 * HOUR - 60_000);
    expect(Date.now() - Date.parse(d.freeWithOpenWork[0].freeSince as string)).toBeGreaterThanOrEqual(40 * 60_000);
    // T's Request info reopened its thread, so its project is open too.
    expect(d.freeWithOpenWork[1]).toMatchObject({ openProjects: 1, openTickets: 1, waiting: 1, freeSince: null });
    // ADR 0070: one row per thread whose turn has been on Sales for over 12 hours, oldest wait first (PA 30 h, PB 15 h).
    // T-337: PA has an open Client issue, so its row is that ticket, as in Requests from Operation.
    expect(d.opsRequestsOver12h.map((r) => [projectName(r.projectId), r.type])).toEqual([['PA', 'CLIENT_ISSUE'], ['PB', 'THREAD']]);
    const issue = await prisma.ticket.findFirstOrThrow({ where: { projectId: projects.PA, type: 'CLIENT_ISSUE', status: 'OPEN' }, select: { id: true } });
    expect(d.opsRequestsOver12h[0].id).toBe(issue.id);
    expect(d.clientUpdatesDue.map((r) => [projectName(r.projectId), r.type])).toEqual([['PA', 'CLIENT_UPDATE_DUE']]);
    // A delivered order is past its date but never late (the one Late rule).
    expect(d.lateOrders.map((r) => projectName(r.projectId))).toEqual(['PA']);
    expect(d.proofPending.map((r) => projectName(r.projectId))).toEqual(['PB']);
    expect(d.deliveredToday.map((r) => projectName(r.projectId))).toEqual(['PD']);
  });

  it('groups the table by station', async () => {
    const d = await desk(lina);
    // ADR 0070 §6: Ops requests are threads waiting on Sales (PA and PB), not tickets (PA has two Request info).
    expect(d.stations).toEqual([
      expect.objectContaining({ stationId, profiles: 2, holdersOnShift: 1, updatesDue: 1, opsRequests: 2, opsRequestsOver12h: 2, highRiskClients: 1 }),
      expect.objectContaining({ stationId: null, profiles: 2, holdersOnShift: 0, updatesDue: 0, opsRequests: 1, opsRequestsOver12h: 0, highRiskClients: 0 }),
    ]);
  });

  it('shows a Lead only their own team', async () => {
    const mine = await desk(lina);
    const all = BOXES.flatMap((k) => mine[k]);
    expect(all.some((r) => projectName(r.projectId) === 'PC' || profileKey(r.profileId) === 'C')).toBe(false);
    const other = await desk(otherLead);
    expect(other.counts).toEqual({ freeWithOpenWork: 1, opsRequestsOver12h: 1, clientUpdatesDue: 1, lateOrders: 1, proofPending: 0, deliveredToday: 0 });
    expect(BOXES.flatMap((k) => other[k]).every((r) => (r.projectId ? projectName(r.projectId) === 'PC' : profileKey(r.profileId) === 'C'))).toBe(true);
    expect((await desk(lina, `?teamId=${teamOne}`)).counts).toEqual(mine.counts);
  });

  it('refuses another team, a member, Operation and a bad team id', async () => {
    expect((await get(lina, `/work/sales-lead-desk?teamId=${teamTwo}`)).status).toBe(403);
    expect((await get(lina, '/work/sales-lead-desk?teamId=not-a-team')).status).toBe(403);
    expect((await get(nadia, '/work/sales-lead-desk')).status).toBe(403);
    expect((await get(nadia, `/work/sales-lead-desk?teamId=${teamOne}`)).status).toBe(403);
    expect((await get(opsLead, '/work/sales-lead-desk')).status).toBe(403);
    expect((await request(app).get('/api/v1/work/sales-lead-desk')).status).toBe(401);
  });
});

describe('T-332 · Live profiles · waiting on Sales and the Lead’s cover fields', () => {
  type LiveRow = { profileId: string; holder: unknown; openProjects: number; openTickets: number; waiting: number; oldestWaitAt: string | null; freeSince?: string | null; updatesDue?: number };
  type LiveMember = { userId: string; rostered?: number; workedToday?: boolean };
  const live = async (as: U) => {
    const res = await get(as, '/shifts/live');
    expect(res.status).toBe(200);
    const rows = res.body.data.profiles as LiveRow[];
    return { res, rows, row: (k: string) => rows.find((r) => r.profileId === profiles[k]) as LiveRow };
  };

  it('counts threads waiting on Sales, never reminders, with the oldest wait', async () => {
    const { row } = await live(lina);
    // A: two Request info and a Request delivery on one thread; Client update due is a reminder and is left out.
    expect(row('A').waiting).toBe(1);
    expect(Date.now() - Date.parse(row('A').oldestWaitAt as string)).toBeGreaterThanOrEqual(30 * HOUR);
    expect(row('B').waiting).toBe(1);
    expect(Math.round((Date.now() - Date.parse(row('B').oldestWaitAt as string)) / HOUR)).toBe(15);
    expect(row('T')).toMatchObject({ waiting: 1 });
    expect(row('I')).toMatchObject({ waiting: 0, oldestWaitAt: null });
    // Only reminders and system tickets on a profile: nothing waits.
    const made = await prisma.ticket.createManyAndReturn({
      data: (['CLIENT_UPDATE_DUE', 'NO_DAILY_LOG', 'ESCALATION', 'NEW_ORDER_UNASSIGNED', 'QC_WAITING'] as const).map((type) => ({
        projectId: projects.PT, type, status: 'OPEN' as const, ownerSide: 'SALES' as const, profileId: profiles.I, openedAt: new Date(Date.now() - 20 * HOUR),
      })),
      select: { id: true },
    });
    expect((await live(lina)).row('I')).toMatchObject({ waiting: 0, oldestWaitAt: null });
    await prisma.ticket.deleteMany({ where: { id: { in: made.map((t) => t.id) } } });
  });

  it('gives a member the same profiles with numbers only: no project, client or thread content', async () => {
    const lead = await live(lina);
    const { res, rows, row } = await live(nadia);
    expect(rows.map((r) => r.profileId)).toEqual(lead.rows.map((r) => r.profileId));
    const SAFE = ['profileId', 'name', 'teamId', 'holder', 'since', 'openProjects', 'openRequests', 'openTickets', 'waiting', 'oldestWaitAt', 'freeSince', 'notified', 'stationId', 'stationName', 'can'];
    for (const r of rows) expect(Object.keys(r).every((k) => SAFE.includes(k))).toBe(true);
    // A profile she does not hold: who holds it, how many wait and (ADR 0077) how many tickets are open; no other count.
    expect(row('B')).toMatchObject({ holder: null, waiting: 1, openProjects: 0, openTickets: lead.row('B').openTickets });
    expect(typeof row('B').freeSince).toBe('string');
    expect(row('B').updatesDue).toBeUndefined();
    // Her own profile keeps its counts.
    expect(row('A').openProjects).toBe(2);
    const text = JSON.stringify(res.body.data);
    for (const name of ['PA', 'PB', 'PT', 'PD']) expect(text).not.toContain(`${name} ${tag}`);
    expect(text).not.toContain(`Client ${tag}`);
    const members = (res.body.data.teams as { members: LiveMember[] }[]).flatMap((t) => t.members);
    expect(members.every((m) => m.rostered === undefined && m.workedToday === undefined)).toBe(true);
  });

  it('adds free since, updates due and the roster for the Lead, and Needs cover equals the dashboard box', async () => {
    const { res, rows, row } = await live(lina);
    expect(row('A')).toMatchObject({ freeSince: null, updatesDue: 1 });
    expect(row('B').updatesDue).toBe(0);
    expect(typeof row('B').freeSince).toBe('string');
    expect(row('I')).toMatchObject({ freeSince: null, updatesDue: 0 });
    // T-334: the board's Needs someone (free with threads waiting on Sales) is the same set as the dashboard box.
    const needsCover = rows.filter((r) => !r.holder && r.waiting > 0).map((r) => r.profileId).sort();
    expect(needsCover).toEqual((await desk(lina)).freeWithOpenWork.map((r) => r.profileId).sort());
    const members = (res.body.data.teams as { members: LiveMember[] }[]).flatMap((t) => t.members);
    expect(members.find((m) => m.userId === nadia.id)).toMatchObject({ rostered: 1, workedToday: true });
    expect(members.find((m) => m.userId === lina.id)).toMatchObject({ rostered: 0, workedToday: false });
  });
});

describe('T-332 · the 30-minute notice for a free profile with threads waiting', () => {
  const notices = async (userId: string) =>
    (await prisma.notification.findMany({ where: { recipientId: userId, type: 'NOBODY_HOLDING', payload: { path: ['reason'], equals: 'NEEDS_SOMEONE' } } }))
      .map((n) => profileKey((n.payload as { profileId: string }).profileId))
      .sort();

  it('waits until the profile has been free with a wait for 30 minutes', async () => {
    // B became free 40 minutes ago; 20 minutes ago it had been free for 20 minutes only. T's ticket is 1 hour old and T was never held.
    await needsSomeoneAlerts(new Date(Date.now() - 20 * 60_000), [teamOne]);
    expect(await notices(lina.id)).toEqual(['T']);
  });

  it('tells the Lead and the members on shift once per free spell', async () => {
    await needsSomeoneAlerts(new Date(), [teamOne]);
    await needsSomeoneAlerts(new Date(), [teamOne]);
    await needsSomeoneAlerts(new Date(Date.now() + 3 * HOUR), [teamOne]);
    // A is held, I has nothing waiting. Nadia is on shift; Rima's session is open too (her hold ended, not her shift).
    expect(await notices(lina.id)).toEqual(['B', 'T']);
    // The board says so, to the member too: "Sales Lead notified".
    const board = (await get(nadia, '/shifts/live')).body.data.profiles as { profileId: string; notified: boolean }[];
    expect(board.filter((r) => r.notified).map((r) => profileKey(r.profileId)).sort()).toEqual(['B', 'T']);
    expect(await notices(nadia.id)).toEqual(['B', 'T']);
    expect(await notices(rima.id)).toEqual(['B', 'T']);
    expect(await notices(otherLead.id)).toEqual([]);
    const { URGENT_TYPES } = await import('../../src/modules/Notification/notification.constant');
    expect(URGENT_TYPES).toContain('NOBODY_HOLDING');
  });

  it('alerts again only after the profile was held and freed again', async () => {
    const hold = await prisma.profileHold.findFirstOrThrow({ where: { profileId: profiles.B }, select: { id: true } });
    await prisma.profileHold.update({ where: { id: hold.id }, data: { endedAt: new Date(Date.now() - 31 * 60_000) } });
    await needsSomeoneAlerts(new Date(), [teamOne]);
    await needsSomeoneAlerts(new Date(), [teamOne]);
    expect(await notices(lina.id)).toEqual(['B', 'B', 'T']);
  });
});
