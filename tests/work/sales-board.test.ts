import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-348 / ADR 0087: the one Sales dashboard (GET /work/sales-board). A member reads the open projects of the profiles
// they hold, a Lead the open projects of the teams they lead with one row per member. Every card equals the rows it
// opens, and the members' rows add up to the Lead's project list.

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
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `SB-${tag}-${name}`, fullName: `${name} ${tag}`, email: `sb-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

const HOUR = 3600_000;
let lina: U, nadia: U, rima: U, otherLead: U, opsLead: U;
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
const project = async (name: string, teamId: string, profile: string, o: { deadlineAt?: Date; workOpen?: boolean; turn?: 'SALES' | 'OPERATION' } = {}) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `SB-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `sb_${tag}_${profile}`, profileId: profiles[profile], clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: o.workOpen ?? true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: { projectId: id, orderKey: `SB-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: teamId, opsStage: 'IN_PROGRESS', priority: 'MEDIUM', deadlineAt: o.deadlineAt ?? null },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
  if (o.turn) await prisma.threadTurn.create({ data: { projectId: id, side: o.turn, since: new Date(Date.now() - 3 * HOUR) } });
};
const ticket = (name: string, profile: string, type: 'REQUEST_DELIVERY' | 'CLIENT_ISSUE') =>
  prisma.ticket.create({
    data: {
      projectId: projects[name], orderId: orders[name], type, status: 'OPEN', openedAt: new Date(Date.now() - 2 * HOUR),
      ownerSide: type === 'CLIENT_ISSUE' ? 'OPERATION' : 'SALES', profileId: type === 'CLIENT_ISSUE' ? null : profiles[profile],
    },
  });

beforeAll(async () => {
  [lina, nadia, rima, otherLead, opsLead] = await Promise.all([mk('Lina'), mk('Nadia'), mk('Rima'), mk('Otherlead'), mk('Opslead')]);
  const opsTeam = await unit('Ops team', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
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
  for (const [key, team] of [['A', teamOne], ['B', teamOne], ['C', teamTwo]] as const)
    profiles[key] = (await prisma.profile.create({ data: { name: `sb_${tag}_${key}`, salesTeamId: team }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `sb ${tag}`, createdById: lina.id },
      select: { id: true },
    })
  ).id;
  // PA (A): waiting on Sales, late, ready for delivery. PI (A): a Client issue open. PX (A): closed thread.
  // PB (B, free): waiting on Operation. PC (C, the other team): waiting on Sales.
  await project('PA', opsTeam, 'A', { turn: 'SALES', deadlineAt: new Date(Date.now() - 24 * HOUR) });
  await project('PI', opsTeam, 'A');
  await project('PX', opsTeam, 'A', { workOpen: false, turn: 'SALES' });
  await project('PB', opsTeam, 'B', { turn: 'OPERATION', deadlineAt: new Date(Date.now() + 24 * HOUR) });
  await project('PC', opsTeam, 'C', { turn: 'SALES' });
  await ticket('PA', 'A', 'REQUEST_DELIVERY');
  await ticket('PI', 'A', 'CLIENT_ISSUE');
  await prisma.updateMeeting.create({ data: { projectId: projects.PA, orderId: orders.PA, scheduledAt: new Date(), createdById: lina.id } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profiles.A));
});

afterAll(async () => {
  const ids = Object.values(projects);
  const profileIds = Object.values(profiles);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `SB-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, [nadia.id], holdShifts);
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.threadTurn.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
type Row = { projectId: string; waitingOn: string | null; readyToDeliver: boolean; clientIssue: boolean; late: boolean; holderId: string | null };
type Member = { userId: string | null; onShift: boolean; profiles: { id: string }[]; projects: number; waitingOnMe: number; readyToDeliver: number; clientIssues: number; late: number };
type Board = { lead: boolean; teams: { teamId: string }[]; counts: Record<string, number>; projects: Row[]; meetingsToday: unknown[]; clientUpdatesDue: unknown[]; members: Member[] };
const board = async (as: U, query = ''): Promise<Board> => {
  const res = await get(as, `/work/sales-board${query}`);
  expect(res.status).toBe(200);
  const d = res.body.data as Board;
  // Every card equals the rows it opens.
  const p = d.projects;
  expect(d.counts).toEqual({
    waitingOnMe: p.filter((r) => r.waitingOn === 'SALES').length,
    waitingOnOps: p.filter((r) => r.waitingOn === 'OPERATION').length,
    readyToDeliver: p.filter((r) => r.readyToDeliver).length,
    clientIssues: p.filter((r) => r.clientIssue).length,
    late: p.filter((r) => r.late).length,
    meetingsToday: d.meetingsToday.length,
    clientUpdatesDue: d.clientUpdatesDue.length,
  });
  return d;
};
const names = (rows: Row[]) => rows.map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId) ?? 'foreign');

describe('T-348 · the one Sales dashboard', () => {
  it('gives a member the open projects of the profiles they hold, waiting on Sales first', async () => {
    const d = await board(nadia);
    expect(d.lead).toBe(false);
    expect(names(d.projects)).toEqual(['PA', 'PI']);
    expect(d.counts).toMatchObject({ waitingOnMe: 1, waitingOnOps: 1, readyToDeliver: 1, clientIssues: 1, late: 1, meetingsToday: 1 });
    expect(d.members).toEqual([]);
    // Waiting on me is the same number as the My Work badge.
    const counts = await get(nadia, '/work/counts');
    expect(counts.body.data.sales.requestsFromOps).toBe(d.counts.waitingOnMe);
  });

  it('gives a member who holds nothing an empty dashboard', async () => {
    const d = await board(rima);
    expect(d.projects).toEqual([]);
    expect(d.counts.waitingOnMe + d.counts.late + d.counts.meetingsToday).toBe(0);
  });

  it('gives the Lead the whole team and one row per member that adds up to the list', async () => {
    const d = await board(lina);
    expect(d.lead).toBe(true);
    expect(d.teams.map((t) => t.teamId)).toEqual([teamOne]);
    expect(names(d.projects)).toEqual(['PA', 'PB', 'PI']);
    expect(d.counts).toMatchObject({ waitingOnMe: 1, waitingOnOps: 2, readyToDeliver: 1, clientIssues: 1, late: 1, meetingsToday: 1 });
    const byUser = new Map(d.members.map((m) => [m.userId, m]));
    expect(byUser.get(nadia.id)).toMatchObject({ onShift: true, profiles: [{ id: profiles.A }], projects: 2, waitingOnMe: 1, readyToDeliver: 1, clientIssues: 1, late: 1 });
    expect(byUser.get(rima.id)).toMatchObject({ onShift: false, profiles: [], projects: 0 });
    expect(byUser.get(null)).toMatchObject({ profiles: [{ id: profiles.B }], projects: 1, waitingOnMe: 0 });
    expect(byUser.has(lina.id)).toBe(false);
    // Each member's count is the number of project rows on their profiles.
    for (const m of d.members) expect(m.projects).toBe(d.projects.filter((r) => r.holderId === m.userId).length);
    expect(d.members.reduce((n, m) => n + m.projects, 0)).toBe(d.projects.length);
  });

  it('keeps each Lead to their own teams and refuses everyone else', async () => {
    expect(names((await board(otherLead)).projects)).toEqual(['PC']);
    expect(names((await board(lina, `?teamId=${teamOne}`)).projects)).toEqual(['PA', 'PB', 'PI']);
    expect((await get(lina, `/work/sales-board?teamId=${teamTwo}`)).status).toBe(403);
    expect((await get(nadia, `/work/sales-board?teamId=${teamOne}`)).status).toBe(403);
    expect((await get(lina, '/work/sales-board?teamId=nope')).status).toBe(403);
    expect((await get(opsLead, '/work/sales-board')).status).toBe(403);
  });
});
