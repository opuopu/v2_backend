import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-333 / ADR 0070: "whose turn" threads. Test cases 1-10 of the task file. Since T-339 / ADR 0073 My tickets lists
// only what waits on me (a row missing from the list is not waiting on the caller), and Noted / On it are gone.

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
import { runTurnTimers } from '../../src/modules/Work/work.turn';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WT-${tag}-${name}`, fullName: name, email: `wt-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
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
        orderNumber: `WT-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `wt_${tag}`, profileId, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: crafters, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true,
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const o = (
    await prisma.order.create({
      data: {
        projectId: id, orderKey: `WT-${tag}-${name}`, orderNumber: name, kamStatus: 'WIP', deliveredByTeamId: crafters, assigneeId, assignedAt: new Date(Date.now() - DAY),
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
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wt ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  profP = await profile('wt_p');
  profQ = await profile('wt_q');
  profFree = await profile('coord_test_profile');
  for (const n of ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6']) await project(n, profP, rafi.id);
  await project('Moving', profQ, rafi.id);
  await project('FreeA', profFree, sumon.id);
  await project('FreeB', profFree, sumon.id);
  shifts.push(await holdProfile(prisma, nadia.id, profP));
  shifts.push(await holdProfile(prisma, nadia.id, profQ));
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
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
const groupOf = async (as: U, name: string) => (await list(as)).rows.find((r) => r.projectId === projects[name])?.group;
const meCount = async (as: U) => (await list(as)).counts.waitingOnMe;
const stage = async (as: U, name: string) => {
  const res = await get(as, `/work/projects/${projects[name]}/work-stage`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
// ADR 0103: Sent to client carries a proof upload of the caller's own.
const proofOf = (as: U) => ({ key: `SENT_PROOF/${as.id}/${randomUUID()}-sent.png`, name: 'sent.png', contentType: 'image/png', size: 2048 });
const turn = (as: U, name: string, action: string) =>
  post(as, `/work/projects/${projects[name]}/turn`, action === 'SENT_TO_CLIENT' ? { action, proof: proofOf(as) } : { action });
const ago = (name: string, hours: number) => prisma.threadTurn.update({ where: { projectId: projects[name] }, data: { since: new Date(Date.now() - hours * HOUR) } });
const turnNotices = async (userIds: string[], name: string) =>
  (await prisma.notification.findMany({ where: { recipientId: { in: userIds }, type: { in: ['TICKET_REMINDER', 'TICKET_ESCALATED'] } }, select: { recipientId: true, type: true, payload: true } })).filter(
    (n) => (n.payload as { projectId?: string; turn?: boolean }).projectId === projects[name] && (n.payload as { turn?: boolean }).turn,
  );

describe('T-333 · whose turn', () => {
  it('case 1: three Sales messages count once for Ops; one Ops reply clears it', async () => {
    const before = await meCount(rafi);
    for (const t of ['First', 'Second', 'Third']) await say(nadia, 'One', 'CLIENT_MESSAGE', `${t} message from Sales`);
    expect(await meCount(rafi)).toBe(before + 1);
    expect(await groupOf(rafi, 'One')).toBe('WAITING_ON_ME');
    const nadiaBefore = await meCount(nadia);
    await say(rafi, 'One', 'WORK_UPDATE', 'Reply from Ops');
    expect(await meCount(rafi)).toBe(before);
    expect(await groupOf(rafi, 'One')).toBeUndefined();
    expect(await meCount(nadia)).toBe(nadiaBefore + 1);
  });

  it('case 2 (2026-12-14): Ops clicks Done on a client concern: a line under the message, the ticket stays open', async () => {
    await say(nadia, 'Two', 'CLIENT_MESSAGE', 'The client is worried about the colours');
    expect(await groupOf(rafi, 'Two')).toBe('WAITING_ON_ME');
    // 2026-12-14: the first message of a waiting period logs "Ticket opened".
    const opened = await prisma.workEvent.findFirst({ where: { projectId: projects.Two, type: 'TICKET_OPENED' }, select: { meta: true } });
    expect(opened?.meta).toMatchObject({ type: 'THREAD', side: 'OPERATION', line: 'Ticket opened · waiting on Operation' });
    const res = await turn(rafi, 'Two', 'DONE');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.turn).toMatchObject({ side: 'OPERATION', marked: ['DONE'] });
    expect(await groupOf(rafi, 'Two')).toBe('WAITING_ON_ME');
    const line = await prisma.workEvent.findFirst({ where: { projectId: projects.Two, type: 'TURN_CLEARED' }, select: { meta: true } });
    expect((line?.meta as { line: string }).line).toMatch(/^Done by Rafi · /);
    // The same mark twice on one message is refused.
    expect((await turn(rafi, 'Two', 'DONE')).status).toBe(409);
    // Only Close ends it.
    expect((await turn(rafi, 'Two', 'CLEAR')).status).toBe(200);
    expect(await groupOf(rafi, 'Two')).toBeUndefined();
  });

  it('ADR 0095 §4: one person posts at most 10 messages a minute in a thread', async () => {
    const at = new Date();
    await prisma.workItem.createMany({
      data: Array.from({ length: 10 }, (_, i) => ({ projectId: projects.Three, kind: 'WORK_UPDATE' as const, fromSide: 'OPERATION' as const, body: `Rate test ${i}`, status: 'NEW' as const, createdById: rafi.id, createdAt: at })),
    });
    const res = await post(rafi, `/work/projects/${projects.Three}/items`, { kind: 'WORK_UPDATE', body: 'One more update', attachments: [], readyToShare: false });
    expect(res.status).toBe(429);
    expect(res.body.message).toBe('You can send up to 10 messages a minute. Wait a moment and try again.');
    // A quick reply chip counts too.
    expect((await post(rafi, `/work/projects/${projects.Three}/quick`, { phrase: 0 })).status).toBe(429);
    // Someone else is not limited, and a minute later it works again.
    await prisma.workItem.updateMany({ where: { projectId: projects.Three, body: { startsWith: 'Rate test' } }, data: { createdAt: new Date(at.getTime() - 61_000) } });
    await say(rafi, 'Three', 'WORK_UPDATE', 'One more update');
    await prisma.workItem.deleteMany({ where: { projectId: projects.Three, body: { startsWith: 'Rate test' } } });
  });

  it('case 3: On it and Noted are no longer offered; the reminder fires; Sent to client is Sales only', async () => {
    await say(nadia, 'Three', 'CLIENT_MESSAGE', 'Any news on the logo?');
    expect((await turn(rafi, 'Three', 'ON_IT')).status).toBe(400);
    expect((await turn(rafi, 'Three', 'NOTED')).status).toBe(400);
    expect((await stage(nadia, 'Three')).turn.onIt).toBeUndefined();
    await ago('Three', 3);
    await runTurnTimers(new Date(), { projectIds: [projects.Three] });
    expect(await turnNotices([rafi.id], 'Three')).toHaveLength(1);
    expect((await turn(rafi, 'Three', 'SENT_TO_CLIENT')).status).toBe(403);
  });

  it('case 4: four Ops updates count once for Sales; Sent to client logs a line and keeps it open', async () => {
    const before = await meCount(nadia);
    for (let i = 1; i <= 4; i += 1) await say(rafi, 'Four', 'WORK_UPDATE', `Update number ${i}`);
    expect(await meCount(nadia)).toBe(before + 1);
    // ADR 0103: no proof, or someone else's upload, is refused before anything is written.
    const bare = await post(nadia, `/work/projects/${projects.Four}/turn`, { action: 'SENT_TO_CLIENT' });
    expect(bare.status).toBe(400);
    expect(bare.body.message).toBe('Add a screenshot of the sent message as proof');
    expect((await post(nadia, `/work/projects/${projects.Four}/turn`, { action: 'SENT_TO_CLIENT', proof: proofOf(rafi) })).status).toBe(400);
    expect((await post(nadia, `/work/projects/${projects.Four}/turn`, { action: 'DONE', proof: proofOf(nadia) })).status).toBe(400);
    // The proof can be 3 MB at most.
    expect((await post(nadia, `/work/projects/${projects.Four}/turn`, { action: 'SENT_TO_CLIENT', proof: { ...proofOf(nadia), size: 3 * 1024 * 1024 + 1 } })).status).toBe(400);
    const res = await turn(nadia, 'Four', 'SENT_TO_CLIENT');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const kept = await prisma.workEvent.findFirst({ where: { projectId: projects.Four, type: 'TURN_CLEARED' }, select: { meta: true } });
    expect((kept?.meta as { proof: { key: string; name: string } }).proof).toMatchObject({ name: 'sent.png' });
    expect((kept?.meta as { proof: { key: string } }).proof.key.startsWith(`SENT_PROOF/${nadia.id}/`)).toBe(true);
    expect(await meCount(nadia)).toBe(before + 1);
    expect(await groupOf(nadia, 'Four')).toBe('WAITING_ON_ME');
    const line = await prisma.workEvent.findFirst({ where: { projectId: projects.Four, type: 'TURN_CLEARED' }, select: { meta: true } });
    expect((line?.meta as { line: string }).line).toMatch(/^Sent by Nadia at \d{1,2}:\d{2} (AM|PM)$/);
  });

  it('case 5: a Client issue stays open after an Ops reply; Resolve closes it; Sales may reopen within 48 h', async () => {
    await say(nadia, 'Five', 'CLIENT_ISSUE', 'Wants a darker header');
    await say(rafi, 'Five', 'WORK_UPDATE', 'Working on it');
    const issue = await prisma.ticket.findFirst({ where: { projectId: projects.Five, type: 'CLIENT_ISSUE' }, select: { id: true, status: true } });
    expect(issue?.status).toBe('OPEN');
    expect(await groupOf(rafi, 'Five')).toBe('WAITING_ON_ME');
    const header = (await stage(rafi, 'Five')).turn;
    expect(header.line).toMatch(/^Client issue open · /);
    expect(header.canResolveIssue).toBe(true);
    expect((await post(rafi, `/tickets/${issue!.id}/resolve`)).status).toBe(200);
    expect(await groupOf(rafi, 'Five')).not.toBe('WAITING_ON_ME');
    const resolved = await prisma.workEvent.findFirst({ where: { projectId: projects.Five, type: 'TICKET_CLOSED' }, orderBy: { id: 'desc' }, select: { meta: true } });
    expect((resolved?.meta as { line: string }).line).toBe('Resolved by Rafi');
    expect((await stage(nadia, 'Five')).turn.reopenable.ticketId).toBe(issue!.id);
    expect((await post(rafi, `/tickets/${issue!.id}/reopen`, { reason: 'Still too light' })).status).toBe(403);
    expect((await post(nadia, `/tickets/${issue!.id}/reopen`, { reason: 'x' })).status).toBe(400);
    expect((await post(nadia, `/tickets/${issue!.id}/reopen`, { reason: 'Still too light' })).status).toBe(200);
    expect(await groupOf(rafi, 'Five')).toBe('WAITING_ON_ME');
    // Past the 48 h window it is refused.
    await post(rafi, `/tickets/${issue!.id}/resolve`);
    await prisma.ticket.update({ where: { id: issue!.id }, data: { closedAt: new Date(Date.now() - 49 * HOUR) } });
    expect((await post(nadia, `/tickets/${issue!.id}/reopen`, { reason: 'Still too light' })).status).toBe(409);
  });

  it('case 6: a Client update due reminder never changes any count', async () => {
    const people = [rafi, imran, nadia, sara];
    const before = await Promise.all(people.map(async (u) => (await list(u)).counts));
    const badges = await Promise.all(people.map(async (u) => (await get(u, '/work/counts')).body.data));
    await prisma.ticket.create({ data: { projectId: projects.Six, orderId: orders.Six, type: 'CLIENT_UPDATE_DUE', ownerSide: 'SALES', profileId: profP, openedAt: new Date() } });
    const after = await Promise.all(people.map(async (u) => (await list(u)).counts));
    expect(after).toEqual(before);
    const badgesAfter = await Promise.all(people.map(async (u) => (await get(u, '/work/counts')).body.data));
    expect(badgesAfter.map((b) => [b.myTickets, b.sales?.requestsFromOps ?? null])).toEqual(badges.map((b) => [b.myTickets, b.sales?.requestsFromOps ?? null]));
    expect((await list(nadia)).rows.find((r) => r.projectId === projects.Six)).toBeUndefined();
    expect((await get(nadia, '/work/my-tickets')).body.data.remindersToday).toBeGreaterThanOrEqual(1);
  });

  it('case 7: badge = dashboard = My tickets = header for Ops member, Ops lead, Sales member, Sales lead', async () => {
    // Something waiting on each side, including a free-profile thread for the Sales Lead.
    await say(nadia, 'Six', 'CLIENT_MESSAGE', 'Question for Ops');
    await say(sumon, 'FreeA', 'WORK_UPDATE', 'Question for Sales');
    for (const who of [rafi, imran]) {
      const page = await list(who, 'WAITING_ON_ME');
      const badge = (await get(who, '/work/counts')).body.data;
      const desk = (await get(who, '/work/my-desk')).body.data;
      expect(page.counts.waitingOnMe).toBeGreaterThan(0);
      expect(badge.myTickets).toBe(page.counts.waitingOnMe);
      expect(desk.counts.waitingOnUs).toBe(page.counts.waitingOnMe);
      expect(page.rows).toHaveLength(page.counts.waitingOnMe);
      const all = await list(who);
      for (const r of all.rows) {
        const h = await get(who, `/work/projects/${r.projectId}/work-stage`);
        expect(h.body.data.waitingOnUs, r.projectId).toBe(r.group === 'WAITING_ON_ME' ? 1 : 0);
      }
    }
    for (const who of [nadia, sara]) {
      const page = await list(who, 'WAITING_ON_ME');
      const badge = (await get(who, '/work/counts')).body.data;
      const desk = (await get(who, '/work/sales-desk')).body.data;
      expect(page.side).toBe('SALES');
      expect(page.counts.waitingOnMe).toBeGreaterThan(0);
      expect(badge.sales.requestsFromOps).toBe(page.counts.waitingOnMe);
      expect(desk.counts.requestsFromOps).toBe(page.counts.waitingOnMe);
      const all = await list(who);
      for (const r of all.rows) {
        const h = await get(who, `/work/projects/${r.projectId}/work-stage`);
        expect(h.body.data.waitingOnSales, r.projectId).toBe(r.group === 'WAITING_ON_ME' ? 1 : 0);
      }
    }
  });

  it('case 8: Waiting on Sales moves with the profile at a shift change, and so does the next reminder', async () => {
    await say(rafi, 'Moving', 'WORK_UPDATE', 'Need the client logo files');
    expect(await groupOf(nadia, 'Moving')).toBe('WAITING_ON_ME');
    const nilaBefore = await meCount(nila);
    // Shift change: Nadia's hold on Q ends, Nila takes it.
    await prisma.profileHold.updateMany({ where: { profileId: profQ, endedAt: null }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    shifts.push(await holdProfile(prisma, nila.id, profQ));
    expect((await list(nadia)).rows.some((r) => r.projectId === projects.Moving)).toBe(false);
    expect(await meCount(nila)).toBe(nilaBefore + 1);
    expect(await groupOf(nila, 'Moving')).toBe('WAITING_ON_ME');
    await ago('Moving', 3);
    await runTurnTimers(new Date(), { projectIds: [projects.Moving] });
    const sent = await turnNotices([nadia.id, nila.id, sara.id], 'Moving');
    expect(sent.map((n) => [n.recipientId, n.type])).toEqual([[nila.id, 'TICKET_REMINDER']]);
    // Once per waiting period.
    await runTurnTimers(new Date(), { projectIds: [projects.Moving] });
    expect(await turnNotices([nila.id], 'Moving')).toHaveLength(1);
  });

  it("case 9: nobody holds the profile: the thread is in the Sales Lead's Mine and gets their reminders", async () => {
    expect(await groupOf(sara, 'FreeA')).toBe('WAITING_ON_ME');
    // A thread on a profile someone holds is not in the Lead's Mine, only in the Team view.
    expect((await list(sara)).rows.some((r) => r.projectId === projects.One)).toBe(false);
    const team = (await get(sara, '/work/my-tickets?team=1')).body.data.rows as Row[];
    expect(team.some((r) => r.projectId === projects.One)).toBe(true);
    await ago('FreeA', 13);
    await runTurnTimers(new Date(), { projectIds: [projects.FreeA] });
    const sent = await turnNotices([sara.id, nadia.id, nila.id], 'FreeA');
    expect(sent.map((n) => [n.recipientId, n.type]).sort()).toEqual([
      [sara.id, 'TICKET_ESCALATED'],
      [sara.id, 'TICKET_REMINDER'],
    ]);
  });

  it('case 10: the Live profiles board reads the turn model; a free profile with 2 waiting threads tops Needs someone, red', async () => {
    await say(sumon, 'FreeB', 'WORK_UPDATE', 'Second question for Sales');
    await ago('FreeA', 13);
    // ADR 0102 §8: a plain Sales member has no profile list.
    expect((await get(nila, '/shifts/live')).status).toBe(403);
    for (const who of [sara]) {
      const res = await get(who, '/shifts/live');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = (res.body.data.profiles as { profileId: string; holder: unknown; waiting: number; oldestWaitAt: string | null }[]).filter((p) => [profP, profQ, profFree].includes(p.profileId));
      const free = rows.find((p) => p.profileId === profFree)!;
      expect(free.holder).toBeNull();
      expect(free.waiting).toBe(2);
      expect(Date.now() - Date.parse(free.oldestWaitAt!)).toBeGreaterThan(12 * HOUR);
      const needsSomeone = rows.filter((p) => !p.holder && p.waiting > 0).sort((a, b) => Date.parse(a.oldestWaitAt!) - Date.parse(b.oldestWaitAt!));
      expect(needsSomeone[0].profileId).toBe(profFree);
    }
    // A Client update due on the profile is a reminder, never a wait.
    await prisma.ticket.create({ data: { projectId: projects.FreeA, orderId: orders.FreeA, type: 'CLIENT_UPDATE_DUE', ownerSide: 'SALES', profileId: profFree, openedAt: new Date() } });
    const again = ((await get(sara, '/shifts/live')).body.data.profiles as { profileId: string; waiting: number }[]).find((p) => p.profileId === profFree);
    expect(again?.waiting).toBe(2);
  });
});

// ADR 0097 (2026-12-14): corner cases found in review.
describe('ADR 0097 · thread corner cases', () => {
  it('§6: Close ticket also closes the Request info ticket, so its timers stop; a Client issue stays', async () => {
    const asked = await post(rafi, `/work/projects/${projects.C1}/items`, { kind: 'ASK_FEEDBACK', body: 'Need the logo files please', attachments: [], readyToShare: false, orderId: orders.C1 });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    // Request info is opened from the ticket menu, not by a post; make one waiting on Sales.
    await prisma.ticket.create({ data: { projectId: projects.C1, orderId: orders.C1, type: 'REQUEST_INFO', ownerSide: 'SALES', openedById: rafi.id, dueAt: new Date(Date.now() + HOUR) } });
    await prisma.ticket.create({ data: { projectId: projects.C1, orderId: orders.C1, type: 'CLIENT_ISSUE', ownerSide: 'OPERATION', openedById: nadia.id } });
    expect(await prisma.ticket.count({ where: { projectId: projects.C1, type: 'REQUEST_INFO', status: 'OPEN' } })).toBe(1);
    expect((await turn(nadia, 'C1', 'CLEAR')).status).toBe(200);
    expect(await prisma.ticket.count({ where: { projectId: projects.C1, type: 'REQUEST_INFO', status: 'OPEN' } })).toBe(0);
    expect(await prisma.ticket.count({ where: { projectId: projects.C1, type: 'CLIENT_ISSUE', status: 'OPEN' } })).toBe(1);
  });

  it('§5: no reminder once the receiver marked the latest message', async () => {
    await say(nadia, 'C2', 'CLIENT_MESSAGE', 'Client asks about the fonts');
    expect((await turn(rafi, 'C2', 'ACKNOWLEDGED')).status).toBe(200);
    await ago('C2', 3);
    await runTurnTimers(new Date(), { projectIds: [projects.C2] });
    expect(await turnNotices([rafi.id, imran.id], 'C2')).toHaveLength(0);
    expect((await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: projects.C2 } })).remindedAt).toBeNull();
  });

  it('§4: with nobody to tell, the reminder is not used up; it fires once someone can receive it', async () => {
    await say(rafi, 'C3', 'WORK_UPDATE', 'Draft is ready for you');
    await prisma.project.update({ where: { id: projects.C3 }, data: { profileId: null } });
    await ago('C3', 3);
    await runTurnTimers(new Date(), { projectIds: [projects.C3] });
    expect((await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: projects.C3 } })).remindedAt).toBeNull();
    const prof = (await prisma.project.findFirstOrThrow({ where: { id: projects.C1 }, select: { profileId: true } })).profileId;
    await prisma.project.update({ where: { id: projects.C3 }, data: { profileId: prof } });
    await runTurnTimers(new Date(), { projectIds: [projects.C3] });
    expect((await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: projects.C3 } })).remindedAt).not.toBeNull();
  });

  it('§3: a read-only (archived) thread refuses the buttons, so they cannot move its lock date', async () => {
    await say(nadia, 'C4', 'CLIENT_MESSAGE', 'One more question here');
    await prisma.project.update({ where: { id: projects.C4 }, data: { status: 'DELIVERED' } });
    await prisma.workEvent.create({ data: { projectId: projects.C4, type: 'KAM_STATUS', meta: { from: 'WIP', to: 'DELIVERED' }, createdAt: new Date(Date.now() - 20 * DAY) } });
    expect((await turn(rafi, 'C4', 'DONE')).status).toBe(409);
    await prisma.project.update({ where: { id: projects.C4 }, data: { status: 'WIP' } });
  });

  it("§2: deleting a reply puts the other side's question back to waiting", async () => {
    await say(nadia, 'C5', 'CLIENT_MESSAGE', 'Is the logo ready yet');
    const reply = await say(rafi, 'C5', 'WORK_UPDATE', 'Yes it is ready');
    expect(await groupOf(rafi, 'C5')).toBeUndefined();
    expect((await post(rafi, `/work/items/${reply}/cancel`)).status).toBe(200);
    expect(await groupOf(rafi, 'C5')).toBe('WAITING_ON_ME');
    expect((await prisma.threadTurn.findUniqueOrThrow({ where: { projectId: projects.C5 } })).side).toBe('OPERATION');
  });

  it('§1 and §8: an edit needs 2 words; edit and delete close 20 minutes after sending', async () => {
    const id = await say(rafi, 'C6', 'WORK_UPDATE', 'First draft sent over');
    const short = await post(rafi, `/work/items/${id}/edit`, { body: 'ok' });
    expect(short.status).toBe(400);
    expect(short.body.message).toBe('Write at least 2 words');
    expect((await post(rafi, `/work/items/${id}/edit`, { body: 'Second draft sent over' })).status).toBe(200);
    await prisma.workItem.update({ where: { id }, data: { createdAt: new Date(Date.now() - 21 * 60_000) } });
    const late = await post(rafi, `/work/items/${id}/edit`, { body: 'Third draft sent over' });
    expect(late.status).toBe(409);
    expect(late.body.message).toBe('A message can be edited for 20 minutes after sending.');
    const del = await post(rafi, `/work/items/${id}/cancel`);
    expect(del.status).toBe(409);
    expect(del.body.message).toBe('A message can be deleted for 20 minutes after sending.');
  });
});
