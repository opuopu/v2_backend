import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-297 / ADR 0060 §1.4, §4: the Lead's backup and Off today. The Lead (or an Operation Manager above, or Super
// Admin) names a backup from the team with away dates; while a row covers today the backup owns "not assigned" and
// QC tickets and gets "Lead's backup" escalations. With no row the Deputy is the backup. Off today is the Lead's toggle.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import type { Actor } from '../../src/authz/types';
import { prisma } from '../../src/lib/prisma';
import { dhakaDay, leadBackupsOf, opsLeadsOf, ownerOf, ownerSelect } from '../../src/modules/Ticket/ticket.owner';
import { runTicketTimerJob } from '../../src/modules/Ticket/ticket.timer.service';
import { assignList } from '../../src/modules/Work/work.assign';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `LB-${tag}-${name}`, fullName: name, email: `lb-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let imran: U, deputy: U, nusrat: U, sumaiya: U, manager: U, outsider: U, otherHead: U, lina: U, admin: U, viewer: U;
const units: string[] = [];
const sources: string[] = [];
let crafters = '';
let otherOps = '';
let harbor = '';
let order = '';
const DAY = 24 * 60 * 60 * 1000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = () => dhakaDay(new Date());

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

beforeAll(async () => {
  [imran, deputy, nusrat, sumaiya, manager, outsider, otherHead, lina, admin, viewer] = await Promise.all([
    mk('Imran'), mk('Deputy'), mk('Nusrat'), mk('Sumaiya'), mk('Manager'), mk('Outsider'), mk('Otherhead'), mk('Lina'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesTeam = await unit('Sales Team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', sales));
  await prisma.membership.createMany({
    data: [
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: deputy.id, unitId: crafters, position: 'DEPUTY' },
      { userId: nusrat.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `lb ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `LB-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `lb_${tag}`, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `LB-${tag}-1`, orderNumber: `LB-${tag}-1`, kamStatus: 'WIP', startDate: new Date('2026-11-01') }, select: { id: true } })).id;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `LB-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const backupIds = (await prisma.leadBackup.findMany({ where: { teamId: { in: units } }, select: { id: true } })).map((r) => r.id);
  const offIds = (await prisma.opsOffDay.findMany({ where: { userId: { in: userIds } }, select: { id: true } })).map((r) => r.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((r) => r.id);
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...backupIds, ...offIds, ...ticketIds, order] } } });
  await prisma.leadBackup.deleteMany({ where: { teamId: { in: units } } });
  await prisma.opsOffDay.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
});

const save = (as: U, body: object, team = crafters) => request(app).post(`/api/v1/ops-teams/${team}/backups`).set(auth(as.id)).send(body);
const list = (as: U, team = crafters) => request(app).get(`/api/v1/ops-teams/${team}/backups`).set(auth(as.id));
const remove = (as: U, id: string) => request(app).delete(`/api/v1/ops-teams/${crafters}/backups/${id}`).set(auth(as.id));
const off = (as: U, userId: string, body: object) => request(app).put(`/api/v1/ops-teams/${crafters}/off-today/${userId}`).set(auth(as.id)).send(body);
const coverToday = (backupUserId: string) => ({ backupUserId, awayFrom: iso(new Date(today().getTime() - DAY)), awayTo: iso(new Date(today().getTime() + 2 * DAY)) });
const actorOf = (id: string): Actor => ({ id, systemRole: 'USER', accountStatus: 'ACTIVE', deleted: false, memberships: [{ unitId: crafters, position: 'HEAD' }], toolPermissions: [], isComplaintManager: false });

describe('T-297 · Lead backup', () => {
  it('with no row the Deputy is the backup and the Lead gets new orders', async () => {
    const res = await list(imran);
    expect(res.status).toBe(200);
    expect(res.body.data.deputy.id).toBe(deputy.id);
    expect(res.body.data.backupToday.id).toBe(deputy.id);
    expect(res.body.data.routingToday.id).toBe(imran.id);
    expect(res.body.data.items).toEqual([]);
    expect(res.body.data.line).toBe('No away dates set. Your Deputy covers by default.');
    expect((await leadBackupsOf(prisma, [crafters])).get(crafters)?.id).toBe(deputy.id);
  });

  it('the Lead saves and removes a backup, with audit rows', async () => {
    const res = await save(imran, coverToday(nusrat.id));
    expect(res.status).toBe(201);
    expect(res.body.data.coversToday).toBe(true);
    const id = res.body.data.id as string;
    expect(await prisma.auditLog.count({ where: { entity: 'LEAD_BACKUP', entityId: id, action: 'CREATE', actorId: imran.id } })).toBe(1);
    const l = await list(imran);
    expect(l.body.data.items).toHaveLength(1);
    expect(l.body.data.routingToday.id).toBe(nusrat.id);
    expect(l.body.data.backupToday.id).toBe(nusrat.id);
    expect((await remove(imran, id)).status).toBe(200);
    expect(await prisma.leadBackup.count({ where: { id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { entity: 'LEAD_BACKUP', entityId: id, action: 'DELETE' } })).toBe(1);
  });

  it('the Operation Manager and Super Admin can manage it', async () => {
    const a = await save(manager, coverToday(nusrat.id));
    expect(a.status).toBe(201);
    expect((await list(admin)).status).toBe(200);
    expect((await remove(admin, a.body.data.id)).status).toBe(200);
    expect((await save(admin, coverToday(sumaiya.id))).status).toBe(201);
  });

  it('refuses a member, another team Lead, a Sales Lead and a Viewer', async () => {
    for (const u of [nusrat, otherHead, lina, viewer, deputy]) {
      expect((await save(u, coverToday(sumaiya.id))).status).toBe(403);
      expect((await list(u)).status).toBe(403);
    }
    const ok = await save(imran, coverToday(sumaiya.id));
    for (const u of [nusrat, otherHead, lina, viewer]) expect((await remove(u, ok.body.data.id)).status).toBe(403);
    // The other team's Lead cannot touch this team even through their own team's path.
    expect((await request(app).delete(`/api/v1/ops-teams/${otherOps}/backups/${ok.body.data.id}`).set(auth(otherHead.id))).status).toBe(404);
  });

  it('checks the backup person and the dates', async () => {
    expect((await save(imran, coverToday(outsider.id))).status).toBe(400);
    expect((await save(imran, coverToday(imran.id))).status).toBe(400);
    expect((await save(imran, { backupUserId: nusrat.id, awayFrom: iso(today()), awayTo: iso(new Date(today().getTime() - DAY)) })).status).toBe(400);
    expect((await save(imran, { backupUserId: nusrat.id, awayFrom: '2020-01-01', awayTo: '2020-01-03' })).status).toBe(400);
    expect((await save(imran, { backupUserId: nusrat.id, awayFrom: '2026-02-30', awayTo: '2026-03-03' })).status).toBe(400);
    expect((await save(imran, coverToday(nusrat.id))).status).toBe(201);
    expect((await save(imran, coverToday(sumaiya.id))).status).toBe(409);
  });

  it('routes "not assigned" and QC to the backup inside the dates and to the Lead outside', async () => {
    const res = await save(imran, coverToday(nusrat.id));
    const awayTo = new Date(`${res.body.data.awayTo}T00:00:00.000Z`);
    const qc = await prisma.ticket.create({ data: { projectId: harbor, orderId: order, type: 'QC_WAITING', ownerSide: 'OPERATION' }, select: ownerSelect });
    const owner = await ownerOf(prisma, qc);
    expect(owner.via).toBe('OPS_LEAD');
    expect(owner.userId).toBe(nusrat.id);
    // The day after the last away day (Dhaka noon), the Lead is back; the day before the first, too.
    expect((await opsLeadsOf(prisma, [crafters], new Date(awayTo.getTime() + DAY + 6 * 3600_000))).get(crafters)?.id).toBe(imran.id);
    expect((await opsLeadsOf(prisma, [crafters], new Date(today().getTime() - 2 * DAY + 6 * 3600_000))).get(crafters)?.id).toBe(imran.id);
    // Inside the window, the last day included.
    expect((await opsLeadsOf(prisma, [crafters], new Date(awayTo.getTime() + 6 * 3600_000))).get(crafters)?.id).toBe(nusrat.id);
    await prisma.ticket.delete({ where: { id: qc.id } });
  });

  it('a backup who left the team no longer stands in', async () => {
    await save(imran, coverToday(sumaiya.id));
    await prisma.membership.deleteMany({ where: { userId: sumaiya.id, unitId: crafters } });
    try {
      expect((await opsLeadsOf(prisma, [crafters])).get(crafters)?.id).toBe(imran.id);
      expect((await leadBackupsOf(prisma, [crafters])).get(crafters)?.id).toBe(deputy.id);
    } finally {
      await prisma.membership.create({ data: { userId: sumaiya.id, unitId: crafters } });
    }
  });

  it('tells the backup they are covering today, for the banner', async () => {
    await save(imran, coverToday(nusrat.id));
    const me = await request(app).get('/api/v1/ops-teams/backup/today').set(auth(nusrat.id));
    expect(me.status).toBe(200);
    expect(me.body.data.isBackup).toBe(true);
    expect(me.body.data.teams[0].teamId).toBe(crafters);
    const not = await request(app).get('/api/v1/ops-teams/backup/today').set(auth(sumaiya.id));
    expect(not.body.data).toEqual({ isBackup: false, teams: [] });
  });

  it('sends the "Lead\'s backup" escalation to the away backup, else the Deputy', async () => {
    const now = new Date();
    const openedAt = new Date(now.getTime() - 200 * 3600_000);
    await save(imran, coverToday(nusrat.id));
    const t1 = await prisma.ticket.create({ data: { projectId: harbor, orderId: order, type: 'QC_WAITING', ownerSide: 'OPERATION', openedAt, dueAt: openedAt }, select: { id: true } });
    await runTicketTimerJob(now, { projectIds: [harbor] });
    const s1 = await prisma.ticketStep.findFirstOrThrow({ where: { ticketId: t1.id, step: 'ESCALATION_1' } });
    expect((s1.meta as { notifiedUserIds: string[] }).notifiedUserIds).toContain(nusrat.id);
    expect((s1.meta as { notifiedUserIds: string[] }).notifiedUserIds).not.toContain(imran.id);
    await prisma.ticket.update({ where: { id: t1.id }, data: { status: 'CLOSED', closedAt: now } });

    await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
    const t2 = await prisma.ticket.create({ data: { projectId: harbor, orderId: order, type: 'QC_WAITING', ownerSide: 'OPERATION', openedAt, dueAt: openedAt }, select: { id: true } });
    await runTicketTimerJob(now, { projectIds: [harbor] });
    const s2 = await prisma.ticketStep.findFirstOrThrow({ where: { ticketId: t2.id, step: 'ESCALATION_1' } });
    expect((s2.meta as { notifiedUserIds: string[] }).notifiedUserIds).toContain(deputy.id);
    await prisma.ticket.update({ where: { id: t2.id }, data: { status: 'CLOSED', closedAt: now } });
  });
});

describe('T-297 · Off today', () => {
  beforeEach(async () => {
    await prisma.opsOffDay.deleteMany({ where: { userId: { in: [nusrat.id, sumaiya.id] } } });
  });

  it('works out the Asia/Dhaka day', () => {
    expect(iso(dhakaDay(new Date('2026-12-07T17:59:00.000Z')))).toBe('2026-12-07');
    expect(iso(dhakaDay(new Date('2026-12-07T18:00:00.000Z')))).toBe('2026-12-08');
  });

  it('the Lead sets and clears it, with audit rows; it shows in the assign list and is gone the next day', async () => {
    const a = await off(imran, nusrat.id, { off: true });
    expect(a.status).toBe(200);
    expect(a.body.data.changed).toBe(true);
    const row = await prisma.opsOffDay.findFirstOrThrow({ where: { userId: nusrat.id } });
    expect(iso(row.day)).toBe(iso(today()));
    expect(await prisma.auditLog.count({ where: { entity: 'OPS_OFF_DAY', entityId: row.id, action: 'CREATE', actorId: imran.id } })).toBe(1);
    expect((await off(imran, nusrat.id, { off: true })).body.data.changed).toBe(false);
    expect(await prisma.opsOffDay.count({ where: { userId: nusrat.id } })).toBe(1);

    const listed = await request(app).get(`/api/v1/ops-teams/${crafters}/off-today`).set(auth(imran.id));
    expect(listed.body.data.userIds).toEqual([nusrat.id]);
    const tree = await getOrgTree();
    const now = new Date();
    const todayList = await assignList(actorOf(imran.id), tree, order, now);
    expect(todayList.members.find((m) => m.id === nusrat.id)?.offToday).toBe(true);
    const tomorrow = await assignList(actorOf(imran.id), tree, order, new Date(now.getTime() + DAY));
    expect(tomorrow.members.find((m) => m.id === nusrat.id)?.offToday).toBe(false);
    // Off today does not block an assign.
    const assign = await request(app).post(`/api/v1/work/orders/${order}/assign`).set(auth(imran.id)).send({ assigneeId: nusrat.id });
    expect(assign.status).toBe(200);
    await prisma.order.update({ where: { id: order }, data: { assigneeId: null, assignedAt: null } });

    const c = await off(imran, nusrat.id, { off: false });
    expect(c.status).toBe(200);
    expect(await prisma.opsOffDay.count({ where: { userId: nusrat.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { entity: 'OPS_OFF_DAY', entityId: row.id, action: 'DELETE' } })).toBe(1);
    expect((await off(imran, nusrat.id, { off: false })).body.data.changed).toBe(false);
  });

  it('only the team Lead (or the backup standing in today) may toggle it', async () => {
    for (const u of [nusrat, deputy, otherHead, lina, viewer, manager, admin]) expect((await off(u, sumaiya.id, { off: true })).status).toBe(403);
    expect(await prisma.opsOffDay.count({ where: { userId: sumaiya.id } })).toBe(0);
    await save(imran, coverToday(nusrat.id));
    expect((await off(nusrat, sumaiya.id, { off: true })).status).toBe(200);
  });

  it('checks the member and the day', async () => {
    expect((await off(imran, outsider.id, { off: true })).status).toBe(400);
    expect((await off(imran, nusrat.id, { off: true, day: iso(new Date(today().getTime() - DAY)) })).status).toBe(400);
    expect((await off(imran, nusrat.id, { off: 'yes' })).status).toBe(400);
    const later = iso(new Date(today().getTime() + DAY));
    const r = await off(imran, nusrat.id, { off: true, day: later });
    expect(r.status).toBe(200);
    expect(r.body.data.day).toBe(later);
  });
});
