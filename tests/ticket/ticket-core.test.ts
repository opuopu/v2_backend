import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-290 / ADR 0060 §6.1: tickets open from Request info, Client issue and Client wants update; the owner is worked
// out when needed (holder or Sales Lead; assignee or Ops Lead); the owner's post or Resolve closes the ticket.
// ADR 0070 §4: only a Client issue opens a ticket from a post now; Request info and Client wants update move the
// thread's turn instead. The owner, reply and Resolve rules still hold for their open rows from before the T-333
// migration, which these tests make directly (`legacy`). A Client issue stays open until Resolve, whatever the reply.

const sent = vi.hoisted(() => [] as { ids: string[]; event: Record<string, unknown> }[]);

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: unknown) => {
    sent.push({ ids, event: event as Record<string, unknown> });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { POST_RATE } from '../../src/modules/Work/work.actions';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { countsFor } from '../../src/modules/Shift/shiftSession.service';
import { dropHolds, holdProfile } from '../helpers/hold';
import { TURN_TIMERS } from '../../src/config/turn';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `TC-${tag}-${name}`, fullName: name, email: `tc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rakib: U, sumaiya: U, imran: U, nadia: U, tanvir: U, lina: U, outsider: U, otherHead: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let profile = '';
let profileName = '';
let currentOrder = '';
let otherOps = '';
const holdShifts: string[] = [];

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

beforeAll(async () => {
  POST_RATE.max = 1000; // this file posts more than 10 messages a minute on purpose
  [rakib, sumaiya, imran, nadia, tanvir, lina, outsider, otherHead, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Sumaiya'), mk('Imran'), mk('Nadia'), mk('Tanvir'), mk('Lina'), mk('Outsider'), mk('Otherhead'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileName = `tc_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `tc ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `TC-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor Bites ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  currentOrder = (await prisma.order.create({ data: { projectId: harbor, orderKey: `TC-${tag}-1`, orderNumber: `TC-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: currentOrder, name: `Harbor Bites ${tag}` } });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `TC-${tag}-` } }, [rakib.id, sumaiya.id]);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id, tanvir.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `TC-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'TICKET', entityId: { in: ticketIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

/** Ends every open hold on the profile, then gives it to `who` (or nobody). */
const setHolder = async (who: U | null) => {
  await prisma.profileHold.updateMany({ where: { profileId: profile, endedAt: null }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER' } });
  if (who) holdShifts.push(await holdProfile(prisma, who.id, profile));
};

beforeEach(async () => {
  // Each test starts with no open ticket, no assignee, the order on no team and Nadia holding the profile.
  await prisma.ticket.updateMany({ where: { projectId: harbor, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
  await prisma.order.update({ where: { id: currentOrder }, data: { assigneeId: null, deliveredByTeamId: null } });
  await setHolder(nadia);
  sent.length = 0;
});

const send = (as: U, body: object) => request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send(body);
const listOf = (as: U) => request(app).get(`/api/v1/tickets/projects/${harbor}`).set(auth(as.id));
const resolve = (as: U, id: string) => request(app).post(`/api/v1/tickets/${id}/resolve`).set(auth(as.id));
const ticketRow = (id: string) => prisma.ticket.findUniqueOrThrow({ where: { id } });

/** Posts a Client issue and returns its ticket. */
const openIssue = async (as: U) => {
  const res = await send(as, { kind: 'CLIENT_ISSUE', body: 'Client is unhappy with the logo' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const itemId = res.body.data.itemId as string;
  const tickets = await prisma.ticket.findMany({ where: { itemId } });
  expect(tickets).toHaveLength(1); // one ticket per item
  return tickets[0];
};
/**
 * Posts a Request info or Client wants update (which opens no ticket since ADR 0070 §4), then adds the open ticket row
 * such a post left before the T-333 migration, so the owner, reply and Resolve rules can be checked on it.
 */
const legacy = async (as: U, kind: 'ASK_FEEDBACK' | 'CLIENT_WANTS_UPDATE') => {
  const res = await send(as, { kind });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const itemId = res.body.data.itemId as string;
  expect(await prisma.ticket.count({ where: { itemId } })).toBe(0);
  const sales = kind === 'ASK_FEEDBACK';
  return prisma.ticket.create({
    data: {
      projectId: harbor, orderId: currentOrder, itemId, type: sales ? 'REQUEST_INFO' : 'CLIENT_WANTS_UPDATE', ownerSide: sales ? 'SALES' : 'OPERATION',
      profileId: sales ? profile : null, openedById: as.id, openedAt: new Date(), dueAt: new Date(Date.now() + 3 * 3600_000),
    },
  });
};
const ownerIn = async (as: U, ticketId: string) => {
  const res = await listOf(as);
  expect(res.status).toBe(200);
  return (res.body.data.tickets as { id: string; owner: { userId: string | null; via: string }; ownerLine: string }[]).find((t) => t.id === ticketId);
};

describe('T-290 · opening', () => {
  it('a Client issue opens an Operation ticket with the order and dueAt from the turn timers; Request info and Client wants update open none and move the turn', async () => {
    const ci = await openIssue(nadia);
    expect(ci).toMatchObject({ type: 'CLIENT_ISSUE', ownerSide: 'OPERATION', profileId: null, orderId: currentOrder, status: 'OPEN', openedById: nadia.id });
    // ADR 0070 §7: the Client issue reminder comes from the turn config, not sla.*.
    expect(ci.dueAt!.getTime() - ci.openedAt.getTime()).toBe(TURN_TIMERS.clientIssue.reminderHours * 3600_000);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: harbor, type: 'TICKET_OPENED', itemId: ci.itemId, meta: { path: ['ticketId'], equals: ci.id } } });
    expect(ev.meta).toMatchObject({ ticketId: ci.id, type: 'CLIENT_ISSUE', ownerSide: 'OPERATION' });
    expect(await prisma.auditLog.count({ where: { entity: 'TICKET', entityId: ci.id, action: 'CREATE' } })).toBe(1);

    // ADR 0070 §4: Request info waits on Sales by the thread's turn, Client wants update on Operation; no ticket, no log line.
    for (const [as, kind, side] of [[rakib, 'ASK_FEEDBACK', 'SALES'], [nadia, 'CLIENT_WANTS_UPDATE', 'OPERATION']] as const) {
      const res = await send(as, { kind });
      expect(res.status).toBe(200);
      const itemId = res.body.data.itemId as string;
      expect(await prisma.ticket.count({ where: { itemId } })).toBe(0);
      expect(await prisma.workEvent.count({ where: { type: 'TICKET_OPENED', itemId } })).toBe(0);
      expect(await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: harbor } })).toMatchObject({ side, latestItemId: itemId });
    }
  });

  it('sends ticket.opened with ids only', async () => {
    const t = await openIssue(nadia);
    const ev = sent.find((s) => s.event.type === 'ticket.opened');
    expect(ev?.event).toEqual({ type: 'ticket.opened', ticketId: t.id, projectId: harbor });
    expect(ev?.ids).toEqual(expect.arrayContaining([nadia.id, rakib.id]));
  });

  it('a plain message opens no ticket', async () => {
    const res = await send(nadia, { kind: 'CLIENT_MESSAGE', body: 'Client says hello' });
    expect(await prisma.ticket.count({ where: { itemId: res.body.data.itemId } })).toBe(0);
  });
});

describe('T-290 · owner', () => {
  it('Sales side: the holder; nobody holding: the Sales Lead; after a take over: the new holder, with no row update', async () => {
    const t = await legacy(rakib, 'ASK_FEEDBACK');
    const before = await ticketRow(t.id);
    expect(await ownerIn(lina, t.id)).toMatchObject({ owner: { userId: nadia.id, via: 'HOLDER' }, ownerLine: 'Owner: Nadia' });

    await setHolder(null);
    expect(await ownerIn(lina, t.id)).toMatchObject({ owner: { userId: lina.id, via: 'SALES_LEAD' }, ownerLine: `Owner: Sales Lead · nobody holds ${profileName}` });

    await setHolder(tanvir);
    expect(await ownerIn(lina, t.id)).toMatchObject({ owner: { userId: tanvir.id, via: 'HOLDER' } });
    expect(await ticketRow(t.id)).toEqual(before);
  });

  it('Operation side: the Ops Lead with no assignee; the assignee; follows a reassign with no row update; the order team wins', async () => {
    const t = await openIssue(nadia);
    const before = await ticketRow(t.id);
    expect(await ownerIn(imran, t.id)).toMatchObject({ owner: { userId: imran.id, via: 'OPS_LEAD' }, ownerLine: 'Owner: Ops Lead · not assigned' });

    await prisma.order.update({ where: { id: currentOrder }, data: { assigneeId: sumaiya.id } });
    expect(await ownerIn(imran, t.id)).toMatchObject({ owner: { userId: sumaiya.id, via: 'ASSIGNEE' }, ownerLine: 'Owner: Sumaiya' });
    await prisma.order.update({ where: { id: currentOrder }, data: { assigneeId: rakib.id } });
    expect(await ownerIn(imran, t.id)).toMatchObject({ owner: { userId: rakib.id, via: 'ASSIGNEE' } });
    expect(await ticketRow(t.id)).toEqual(before);

    await prisma.order.update({ where: { id: currentOrder }, data: { assigneeId: null, deliveredByTeamId: otherOps } });
    expect(await ownerIn(admin, t.id)).toMatchObject({ owner: { userId: otherHead.id, via: 'OPS_LEAD' } });
  });
});

describe('T-290 · closing by reply', () => {
  it('Request info: another person’s post leaves it open; the owner’s post closes it with the log line, audit, notice and event', async () => {
    const t = await legacy(rakib, 'ASK_FEEDBACK');
    expect((await send(lina, { kind: 'CLIENT_MESSAGE', body: 'Lead says hi' })).status).toBe(200);
    expect((await ticketRow(t.id)).status).toBe('OPEN');

    sent.length = 0;
    const res = await send(nadia, { kind: 'CLIENT_MESSAGE', body: 'Here is the info' });
    expect(res.status).toBe(200);
    const row = await ticketRow(t.id);
    expect(row).toMatchObject({ status: 'CLOSED', closedById: nadia.id });
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { type: 'TICKET_CLOSED', itemId: t.itemId } });
    expect((ev.meta as { line: string }).line).toMatch(/^Ticket closed by Nadia · \d+ min$/);
    expect(ev.meta).toMatchObject({ ticketId: t.id, how: 'REPLY', replyItemId: res.body.data.itemId });
    // The post's answer carries the closing line too.
    expect((res.body.data.events as { type: string }[]).map((e) => e.type)).toContain('TICKET_CLOSED');
    expect(await prisma.auditLog.count({ where: { entity: 'TICKET', entityId: t.id, action: 'STATUS_CHANGE' } })).toBe(1);
    const notice = await prisma.notification.findFirst({ where: { recipientId: rakib.id, type: 'TICKET_CLOSED' } });
    expect((notice?.payload as { text: string }).text).toBe(`Nadia answered your Request info on Harbor Bites ${tag}`);
    expect(sent.find((s) => s.event.type === 'ticket.closed')?.event).toEqual({ type: 'ticket.closed', ticketId: t.id, projectId: harbor });
  });

  it('Client issue: neither a team member’s nor the Ops Lead owner’s post closes it; only Resolve does (ADR 0070 §4)', async () => {
    const t = await openIssue(nadia);
    expect((await send(rakib, { kind: 'WORK_UPDATE', body: 'Working on it' })).status).toBe(200);
    expect((await ticketRow(t.id)).status).toBe('OPEN');
    expect((await send(imran, { kind: 'WORK_UPDATE', body: 'Fixed the logo' })).status).toBe(200);
    expect((await ticketRow(t.id)).status).toBe('OPEN');
    expect((await resolve(imran, t.id)).status).toBe(200);
    expect(await ticketRow(t.id)).toMatchObject({ status: 'CLOSED', closedById: imran.id });
  });

  it('a one-tap request from the owner does not count as a reply', async () => {
    const t = await openIssue(nadia);
    expect((await send(imran, { kind: 'ASK_FEEDBACK' })).status).toBe(200);
    expect((await ticketRow(t.id)).status).toBe('OPEN');
  });
});

describe('T-290 · Resolve', () => {
  it('refused for a non-owner, the other side, a Viewer, Super Admin and another team; the owner closes it once', async () => {
    const t = await legacy(nadia, 'CLIENT_WANTS_UPDATE');
    for (const as of [rakib, nadia, admin]) {
      const res = await resolve(as, t.id);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Only the ticket owner can resolve it.');
    }
    const v = await resolve(viewer, t.id);
    expect(v.status).toBe(403);
    expect(v.body.message).toBe('You have view-only access.');
    expect((await resolve(outsider, t.id)).status).toBe(404);
    expect((await ticketRow(t.id)).status).toBe('OPEN');

    sent.length = 0;
    const ok = await resolve(imran, t.id);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ id: t.id, status: 'CLOSED' });
    expect(await ticketRow(t.id)).toMatchObject({ status: 'CLOSED', closedById: imran.id });
    expect(await prisma.auditLog.count({ where: { entity: 'TICKET', entityId: t.id, action: 'RESOLVE' } })).toBe(1);
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { type: 'TICKET_CLOSED', itemId: t.itemId } });
    expect(ev.meta).toMatchObject({ how: 'RESOLVE', by: 'Imran' });
    expect(sent.some((s) => s.event.type === 'ticket.closed' && s.event.ticketId === t.id)).toBe(true);

    const again = await resolve(imran, t.id);
    expect(again.status).toBe(409);
    expect(again.body.message).toBe('This ticket is already closed.');
  });

  it('a Sales ticket resolves only by the current holder', async () => {
    const t = await legacy(rakib, 'ASK_FEEDBACK');
    expect((await resolve(lina, t.id)).status).toBe(403);
    await setHolder(tanvir);
    expect((await resolve(nadia, t.id)).status).toBe(403);
    expect((await resolve(tanvir, t.id)).status).toBe(200);
  });

  it('refuses a bad id and an unknown ticket with 404', async () => {
    expect((await resolve(imran, 'nope')).status).toBe(404);
    expect((await resolve(imran, randomUUID())).status).toBe(404);
  });
});

describe('T-290 · reads', () => {
  it('the project list is hidden from people who may not see the project', async () => {
    const t = await openIssue(nadia);
    expect((await listOf(outsider)).status).toBe(404);
    const res = await listOf(viewer);
    expect(res.status).toBe(200);
    expect(res.body.data.tickets[0]).toMatchObject({ id: t.id, name: 'Client issue', late: false });
  });

  it('my tickets and team counts for the Home cards; shift counts count open Sales tickets', async () => {
    const ri = await legacy(rakib, 'ASK_FEEDBACK');
    const ci = await openIssue(nadia);
    const mine = (as: U) => request(app).get('/api/v1/tickets/mine').set(auth(as.id));
    const n = (await mine(nadia)).body.data;
    expect(n.tickets.map((t: { id: string }) => t.id)).toEqual([ri.id]);
    const l = (await mine(lina)).body.data;
    expect(l.counts).toEqual({ mine: 0, team: 1 });
    const i = (await mine(imran)).body.data;
    expect(i.tickets.map((t: { id: string }) => t.id)).toEqual([ci.id]);
    expect(i.counts).toEqual({ mine: 1, team: 1 });
    expect((await countsFor([profile], new Date())).get(profile)?.openTickets).toBe(1);
  });
});
