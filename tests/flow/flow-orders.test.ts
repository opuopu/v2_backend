import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0102 / T-383: the version 2 lists and dashboards. A count equals its list, each role reads only its own
// orders, no listed row opens a refused page, Sales members get nothing of profiles they do not hold, a message held
// for QC never shows to Sales, and only the right Operations Manager or the Super Admin assigns a team.
// Real database; assertions look only at this file's rows (the search text is this run's tag).

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `FL-${tag}-${name}`, fullName: `${name} ${tag}`, email: `fl-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

const DAY = 24 * 3600_000;
const HELD_TEXT = `HELD-FOR-QC-${tag}`;
let admin: U, viewer: U, mgrA: U, mgrB: U, leadA: U, memA: U, memA2: U, sLead: U, sMem: U, sMem2: U;
const units: string[] = [];
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
let lineA = '', lineB = '', tA = '', tB = '', sTeam = '', pHeld = '', pFree = '', shiftId = '', typeId = '';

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
type Stage = 'TODO' | 'IN_PROGRESS' | 'QC' | 'DELIVERY_REQUESTED' | 'DONE';
type In = { teamId: string | null; stage?: Stage; assigneeId?: string; profile?: 'held' | 'free'; kam?: 'WIP' | 'DELIVERED' | 'CANCELLED'; status?: 'WIP' | 'MAINTENANCE'; serviceLineId?: string; category?: string; deadlineAt?: Date };
const project = async (name: string, o: In) => {
  const profileId = o.profile === 'held' ? pHeld : o.profile === 'free' ? pFree : null;
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `FL-${tag}-${name}`, rowHash: 'h', profileName: o.profile ? `fl_${o.profile}_${tag}` : `fl_none_${tag}`, profileId, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        teamId: o.teamId, serviceLineId: o.serviceLineId ?? null, category: o.category ?? null, status: o.status ?? 'WIP', lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects[name] = id;
  const order = await prisma.order.create({
    data: {
      projectId: id, orderKey: `FL-${tag}-${name}`, orderNumber: `FL-${tag}-${name}`, kamStatus: o.kam ?? 'WIP', deliveredByTeamId: o.teamId, assigneeId: o.assigneeId ?? null,
      opsStage: o.stage ?? 'TODO', deadlineAt: o.deadlineAt ?? new Date(Date.now() + 10 * DAY),
    },
    select: { id: true },
  });
  await prisma.project.update({ where: { id }, data: { currentOrderId: order.id } });
  orders[name] = order.id;
};

type Row = { orderId: string; projectId: string; client: string; status: string; step: string; nextStep: string; withPerson: { id: string } | null };
type Tabs = Record<'open' | 'overdue' | 'soon' | 'issues' | 'delivered' | 'all', number>;
const list = async (who: U, query: Record<string, string> = {}) => {
  const res = await request(app).get('/api/v1/flow/orders').query({ q: tag, ...query }).set(auth(who.id));
  expect(res.status).toBe(200);
  return res.body as { data: Row[]; meta: { total: number; tabs: Tabs } };
};
const names = (rows: Row[]) => rows.map((r) => Object.keys(projects).find((k) => projects[k] === r.projectId)).sort();
const seen = async (who: U) => names((await list(who, { tab: 'all' })).data);

beforeAll(async () => {
  [admin, viewer, mgrA, mgrB, leadA, memA, memA2, sLead, sMem, sMem2] = await Promise.all([
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }), mk('MgrA'), mk('MgrB'), mk('LeadA'), mk('MemA'), mk('MemB'), mk('SLead'), mk('SMem'), mk('SMemTwo'),
  ]);
  const ops = await dept('OPERATION');
  lineA = await unit('Flow line A', 'SERVICE_LINE', ops);
  lineB = await unit('Flow line B', 'SERVICE_LINE', ops);
  tA = await unit('Flow team A', 'TEAM', lineA);
  tB = await unit('Flow team B', 'TEAM', lineB);
  sTeam = await unit('Flow sales team', 'TEAM', await unit('Flow sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: mgrA.id, unitId: lineA, position: 'HEAD' },
      { userId: mgrB.id, unitId: lineB, position: 'HEAD' },
      { userId: leadA.id, unitId: tA, position: 'HEAD' },
      { userId: memA.id, unitId: tA },
      { userId: memA2.id, unitId: tA },
      { userId: sLead.id, unitId: sTeam, position: 'HEAD' },
      { userId: sMem.id, unitId: sTeam },
      { userId: sMem2.id, unitId: sTeam },
    ],
  });
  invalidateOrgTree();
  pHeld = (await prisma.profile.create({ data: { name: `fl_held_${tag}`, salesTeamId: sTeam }, select: { id: true } })).id;
  pFree = (await prisma.profile.create({ data: { name: `fl_free_${tag}`, salesTeamId: sTeam }, select: { id: true } })).id;
  shiftId = (await prisma.shift.create({ data: { name: `FL shift ${tag}`, startTime: '09:00', endTime: '17:00' } })).id;
  const session = await prisma.shiftSession.create({ data: { userId: sMem.id, shiftId, startedAt: new Date(), plannedEndAt: new Date(Date.now() + 8 * 3600_000) } });
  await prisma.profileHold.create({ data: { profileId: pHeld, userId: sMem.id, shiftId, shiftSessionId: session.id, startedAt: new Date() } });
  typeId = (await prisma.projectType.create({ data: { name: `FL type ${tag}`, matchWords: [], tasks: [], requiredFiles: [] }, select: { id: true } })).id;

  await project('noTeamA', { teamId: null, serviceLineId: lineA, profile: 'free' });
  await project('noTeamUnknown', { teamId: null, category: `zz unknown ${tag}` });
  await project('needMember', { teamId: tA });
  await project('checklist', { teamId: tA, assigneeId: memA.id, profile: 'held' });
  await project('work', { teamId: tA, stage: 'IN_PROGRESS', assigneeId: memA2.id, profile: 'free', deadlineAt: new Date(Date.now() - DAY) });
  await project('qc', { teamId: tA, stage: 'QC', assigneeId: memA.id, profile: 'held', deadlineAt: new Date(Date.now() + DAY) });
  await project('send', { teamId: tA, stage: 'DELIVERY_REQUESTED', assigneeId: memA.id, profile: 'held' });
  await project('delivered', { teamId: tA, stage: 'DONE', kam: 'DELIVERED', assigneeId: memA.id });
  await project('cancelled', { teamId: tA, stage: 'DONE', kam: 'CANCELLED' });
  await project('maintenance', { teamId: tA, stage: 'IN_PROGRESS', status: 'MAINTENANCE', assigneeId: memA.id });
  await project('teamB', { teamId: tB, stage: 'IN_PROGRESS' });

  // The QC order's thread waits on Sales, and its latest message is still held for QC.
  const held = await prisma.workItem.create({ data: { projectId: projects.qc, orderId: orders.qc, kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: HELD_TEXT, updateType: 'DELIVERY', qcState: 'PENDING', createdById: memA.id }, select: { id: true } });
  await prisma.threadTurn.create({ data: { projectId: projects.qc, side: 'SALES', since: new Date(), latestItemId: held.id } });
  await prisma.issueEntry.create({ data: { orderNumber: `FL-${tag}-checklist`, projectId: projects.checklist, clientName: `checklist ${tag}`, summary: `Issue ${tag}`, serviceLineId: lineA, teamId: tA, createdById: sMem.id } });
});

afterAll(async () => {
  const ids = Object.values(projects);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `FL-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.threadTurn.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workProjectRead.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profileHold.deleteMany({ where: { profileId: { in: [pHeld, pFree] } } });
  await prisma.shiftSession.deleteMany({ where: { shiftId } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.profile.deleteMany({ where: { id: { in: [pHeld, pFree] } } });
  await prisma.projectType.deleteMany({ where: { id: typeId } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: [...ids, ...Object.values(orders)] } }] } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('GET /flow/orders', () => {
  it('needs a session', async () => {
    for (const path of ['orders', 'overview', 'sales-overview', `projects/${randomUUID()}`, `team-choices?orderId=${randomUUID()}`]) expect((await request(app).get(`/api/v1/flow/${path}`)).status).toBe(401);
    expect((await request(app).post(`/api/v1/flow/orders/${randomUUID()}/team`).send({})).status).toBe(401);
  });

  it('each tab count is the length of its list, Maintenance is listed like any other and Cancelled is in none', async () => {
    const all = await list(admin, { tab: 'all' });
    expect(names(all.data)).toEqual(['checklist', 'delivered', 'maintenance', 'needMember', 'noTeamA', 'noTeamUnknown', 'qc', 'send', 'teamB', 'work']);
    expect(all.data.find((r) => r.projectId === projects.maintenance)).toMatchObject({ service: 'Maintenance' });
    expect(all.meta.tabs).toEqual({ open: 9, overdue: 1, soon: 1, issues: 1, delivered: 1, all: 10 });
    for (const tab of ['open', 'overdue', 'soon', 'issues', 'delivered', 'all'] as const) {
      const got = await list(admin, { tab });
      expect(got.data.length).toBe(got.meta.tabs[tab]);
      expect(got.meta.total).toBe(got.meta.tabs[tab]);
    }
    expect(names((await list(admin, { tab: 'overdue' })).data)).toEqual(['work']);
    expect(names((await list(admin, { tab: 'soon' })).data)).toEqual(['qc']);
    expect(names((await list(admin, { tab: 'issues' })).data)).toEqual(['checklist']);
  });

  it('a status filter lists exactly the rows the step function puts in it, with any tab', async () => {
    const want = { needsTeam: ['noTeamA', 'noTeamUnknown'], needsMember: ['needMember', 'teamB'], readyToStart: ['checklist'], inProgress: ['maintenance', 'work'], inQc: ['qc'], readyToSend: ['send'], delivered: ['delivered'] };
    for (const [status, rows] of Object.entries(want)) {
      const got = await list(admin, { tab: 'all', status });
      expect(names(got.data)).toEqual(rows);
      expect(got.data.every((r) => r.status === status)).toBe(true);
      expect(got.meta.total).toBe(rows.length);
    }
    const both = await list(admin, { tab: 'delivered', status: 'delivered' });
    expect([names(both.data), both.meta.total, both.meta.tabs.delivered]).toEqual([['delivered'], 1, 1]);
    expect((await list(admin, { tab: 'all', serviceLineId: lineA })).meta.total).toBe(8);
    expect(names((await list(admin, { tab: 'all', teamId: tB })).data)).toEqual(['teamB']);
    expect(names((await list(admin, { tab: 'all', assigneeId: memA2.id })).data)).toEqual(['work']);
  });

  it('names the real person who has the order', async () => {
    const rows = (await list(admin, { tab: 'all' })).data;
    const of = (name: string) => rows.find((r) => r.projectId === projects[name])!;
    expect(of('noTeamA')).toMatchObject({ step: 'TEAM', nextStep: 'Assign a team', withPerson: { id: mgrA.id } });
    expect(of('needMember')).toMatchObject({ step: 'MEMBER', withPerson: { id: leadA.id } });
    expect(of('checklist')).toMatchObject({ step: 'CHECKLIST', nextStep: 'Start work on the issue', withPerson: { id: memA.id } });
    expect(of('qc')).toMatchObject({ step: 'QC', nextStep: 'Check the delivery', withPerson: { id: leadA.id } });
    expect(of('send')).toMatchObject({ step: 'SEND', withPerson: { id: sMem.id } });
    expect(JSON.stringify(rows)).not.toMatch(/cents|amount|value/i);
  });

  it('a needs-a-team card carries the sheet text and the team of the client\'s last other order', async () => {
    const card = async () => {
      const data = (await request(app).get('/api/v1/flow/overview').set(auth(mgrA.id))).body.data;
      return data.assignTeam.find((c: Row) => c.orderId === orders.noTeamA);
    };
    expect(await card()).toMatchObject({ deliveredBy: null, earlierTeam: null });
    await project('earlier', { teamId: tA, stage: 'DONE', kam: 'DELIVERED' });
    try {
      await prisma.project.update({ where: { id: projects.earlier }, data: { clientUserId: `noTeamA ${tag}` } });
      await prisma.order.update({ where: { id: orders.noTeamA }, data: { deliveredBy: ' Somebody Else ' } });
      expect(await card()).toMatchObject({ deliveredBy: 'Somebody Else', earlierTeam: { id: tA, name: `Flow team A ${tag}` } });
    } finally {
      await prisma.order.update({ where: { id: orders.noTeamA }, data: { deliveredBy: null } });
      await prisma.project.update({ where: { id: projects.earlier }, data: { currentOrderId: null } });
      await prisma.order.delete({ where: { id: orders.earlier } });
      await prisma.project.delete({ where: { id: projects.earlier } });
      delete projects.earlier;
      delete orders.earlier;
    }
  });

  it('the overview counts equal the lists of the same person', async () => {
    for (const who of [mgrA, leadA, memA, viewer]) {
      const o = (await request(app).get('/api/v1/flow/overview').set(auth(who.id))).body.data;
      const tabs = (await request(app).get('/api/v1/flow/orders').set(auth(who.id))).body.meta.tabs as Tabs;
      expect([o.openTotal, o.overdue, o.dueSoon, o.counts.delivered]).toEqual([tabs.open, tabs.overdue, tabs.soon, tabs.delivered]);
      // The open issues are the number of the Issues page, which also holds issues of orders no longer on the list.
      const issues = (await request(app).get('/api/v1/work/issues').set(auth(who.id))).body.data.counts as { open: number };
      expect(o.openIssues).toBe(issues.open);
      for (const status of Object.keys(o.counts)) {
        const res = await request(app).get('/api/v1/flow/orders').query({ tab: 'all', status }).set(auth(who.id));
        expect(res.body.meta.total).toBe(o.counts[status]);
      }
    }
    const lead = (await request(app).get('/api/v1/flow/overview').set(auth(leadA.id))).body.data;
    expect(lead.role).toBe('OPS_LEADER');
    expect(lead.counts).toEqual({ needsTeam: 0, needsMember: 1, readyToStart: 1, inProgress: 2, inQc: 1, readyToSend: 1, delivered: 1 });
    expect(lead.assignMember.map((c: Row) => c.projectId)).toEqual([projects.needMember]);
    expect(lead.members.map((m: { id: string }) => m.id).sort()).toEqual([leadA.id, memA.id, memA2.id].sort());
    const mgr = (await request(app).get('/api/v1/flow/overview').set(auth(mgrA.id))).body.data;
    expect(mgr.role).toBe('OPS_MANAGER');
    // 2026-12-30: an order whose service has no service line is the Super Admin's alone.
    expect(mgr.assignTeam.map((c: Row) => c.projectId)).toContain(projects.noTeamA);
    expect(mgr.assignTeam.map((c: Row) => c.projectId)).not.toContain(projects.noTeamUnknown);
    expect(mgr.teams.map((t: { id: string }) => t.id)).toEqual([tA]);
    const mem = (await request(app).get('/api/v1/flow/overview').set(auth(memA.id))).body.data;
    expect(mem.role).toBe('OPS_MEMBER');
    expect(mem.myOrders.map((r: Row) => r.projectId).sort()).toEqual([projects.checklist, projects.maintenance, projects.qc, projects.send].sort());
    expect(mem.nextSteps).toEqual([expect.objectContaining({ orderId: orders.checklist, urgent: true, text: 'Start work on the issue' }), expect.objectContaining({ orderId: orders.maintenance })]);
    expect(mem.issuesToResolve).toHaveLength(1);
    expect(lead.issuesToResolve.map((i: { projectId: string }) => i.projectId)).toEqual([projects.checklist]);
  });
});

describe('scope per role', () => {
  it('each role lists only its own orders', async () => {
    expect(await seen(viewer)).toEqual(await seen(admin));
    expect(await seen(mgrA)).toEqual(['checklist', 'delivered', 'maintenance', 'needMember', 'noTeamA', 'qc', 'send', 'work']);
    // The other Manager: their own team. The order whose service line cannot be known is the Super Admin's alone (2026-12-30).
    expect(await seen(mgrB)).toEqual(['teamB']);
    expect(await seen(leadA)).toEqual(['checklist', 'delivered', 'maintenance', 'needMember', 'qc', 'send', 'work']);
    expect(await seen(memA)).toEqual(['checklist', 'delivered', 'maintenance', 'qc', 'send']);
    expect(await seen(memA2)).toEqual(['work']);
    expect(await seen(sLead)).toEqual(['checklist', 'noTeamA', 'qc', 'send', 'work']);
    expect(await seen(sMem)).toEqual(['checklist', 'qc', 'send']);
    expect(await seen(sMem2)).toEqual([]);
  });

  it('every listed row opens, and a row outside the list does not', async () => {
    for (const who of [mgrA, mgrB, leadA, memA, sLead, sMem, viewer]) {
      const rows = (await list(who, { tab: 'all' })).data;
      for (const r of rows) {
        const res = await request(app).get(`/api/v1/flow/projects/${r.projectId}`).set(auth(who.id));
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ orderId: r.orderId, status: r.status });
        expect(res.body.data.rail).toHaveLength(8);
      }
    }
    for (const [who, name] of [[sMem, 'work'], [sMem2, 'checklist'], [memA2, 'checklist'], [memA, 'teamB'], [leadA, 'teamB']] as const) {
      expect([403, 404]).toContain((await request(app).get(`/api/v1/flow/projects/${projects[name]}`).set(auth(who.id))).status);
    }
    // Another project's order is not found on this project.
    expect((await request(app).get(`/api/v1/flow/projects/${projects.qc}`).query({ orderId: orders.send }).set(auth(admin.id))).status).toBe(404);
    const page = (await request(app).get(`/api/v1/flow/projects/${projects.checklist}`).set(auth(memA.id))).body.data;
    expect(page).toMatchObject({ yourTurn: true, openIssues: [{ title: `Issue ${tag}` }], can: { confirmChecklist: true, assignTeam: false, assignMember: false, checkQc: false } });
    const qc = (await request(app).get(`/api/v1/flow/projects/${projects.qc}`).set(auth(leadA.id))).body.data;
    expect(qc.can).toMatchObject({ checkQc: true, assignMember: true, assignTeam: false, escalateToManager: true });
    for (const who of [mgrA, admin]) expect((await request(app).get(`/api/v1/flow/projects/${projects.qc}`).set(auth(who.id))).body.data.can).toMatchObject({ assignMember: true, escalateToManager: false });
    expect(Object.values((await request(app).get(`/api/v1/flow/projects/${projects.qc}`).set(auth(viewer.id))).body.data.can)).toEqual([false, false, false, false, false, false, false, false]);
  });

  it('each dashboard answers only its own roles', async () => {
    for (const who of [sLead, sMem]) expect((await request(app).get('/api/v1/flow/overview').set(auth(who.id))).status).toBe(403);
    for (const who of [admin, viewer, mgrA, leadA, memA]) expect((await request(app).get('/api/v1/flow/sales-overview').set(auth(who.id))).status).toBe(403);
  });

  it('a Sales member reads only held profiles and never a message held for QC', async () => {
    const res = await request(app).get('/api/v1/flow/sales-overview').set(auth(sMem.id));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d).toMatchObject({ role: 'SALES_MEMBER', profilesHeld: 1, openIssues: 1, waitingForMe: 1, readyToSend: 1, members: [], freeProfiles: [] });
    expect(d.shift.name).toBe(`FL shift ${tag}`);
    expect(d.readyToSendList.map((r: Row) => r.projectId)).toEqual([projects.send]);
    expect(d.waitingList).toEqual([expect.objectContaining({ projectId: projects.qc, preview: '' })]);
    expect(d.myOrders.map((r: Row) => r.projectId).sort()).toEqual([projects.checklist, projects.qc, projects.send].sort());
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(HELD_TEXT);
    expect(text).not.toContain(`fl_free_${tag}`);
    expect(text).not.toContain(`work ${tag}`);

    const other = (await request(app).get('/api/v1/flow/sales-overview').set(auth(sMem2.id))).body;
    expect(other.data).toMatchObject({ shift: null, profilesHeld: 0, waitingForMe: 0, readyToSend: 0, myOrders: [], readyToSendList: [], waitingList: [], freeProfiles: [], members: [] });
    expect(JSON.stringify(other)).not.toContain(tag);

    const lead = (await request(app).get('/api/v1/flow/sales-overview').set(auth(sLead.id))).body;
    expect(lead.data).toMatchObject({ role: 'SALES_LEADER', waitingForMe: 1, readyToSend: 1, freeProfiles: [{ id: pFree, name: `fl_free_${tag}`, waiting: 0 }] });
    expect(lead.data.members.find((m: { id: string }) => m.id === sMem.id)).toMatchObject({ onShift: `FL shift ${tag}`, profiles: 1, waiting: 1, readyToSend: 1, openIssues: 1 });
    expect(JSON.stringify(lead)).not.toContain(HELD_TEXT);
  });
});

describe('assign a team', () => {
  const post = (who: U, order: string, body: Record<string, unknown>) => request(app).post(`/api/v1/flow/orders/${orders[order]}/team`).set(auth(who.id)).send(body);
  const choices = (who: U, order: string) => request(app).get('/api/v1/flow/team-choices').query({ orderId: orders[order] }).set(auth(who.id));

  it('refuses everyone but the Manager of the service line and the Super Admin', async () => {
    for (const who of [leadA, memA, sLead, sMem, viewer, mgrB]) {
      expect([403, 404]).toContain((await post(who, 'noTeamA', { teamId: tA })).status);
      expect([403, 404]).toContain((await choices(who, 'noTeamA')).status);
    }
    // A Team Leader cannot move an order of their own team either.
    expect((await post(leadA, 'needMember', { teamId: tB })).status).toBe(403);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orders.noTeamA } })).deliveredByTeamId).toBeNull();
  });

  it('an order without a team: a Manager sees every Operation team (ADR 0157); a non-Operation team is refused; the project type is checked', async () => {
    const mine = await choices(mgrA, 'noTeamA');
    expect(mine.status).toBe(200);
    // ADR 0142: each choice also names its Leader and says whether it is ticked. ADR 0157: other Managers' teams are listed too.
    expect(mine.body.data.find((t: { id: string }) => t.id === tA)).toEqual({ id: tA, name: `Flow team A ${tag}`, leader: expect.any(String), selected: false, removable: true });
    expect(mine.body.data.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining([tA, tB]));
    expect(mine.body.data.map((t: { id: string }) => t.id)).not.toContain(sTeam);
    expect(mine.body.data.some((t: { manager?: string; line?: string }) => t.manager || t.line)).toBe(false);
    // A team that is not an Operation team is refused, as main team and as an extra team; nothing is saved.
    expect((await post(mgrA, 'noTeamA', { teamIds: [sTeam] })).body.message).toBe('Pick one of your own teams.');
    expect((await post(mgrA, 'noTeamA', { teamIds: [sTeam] })).status).toBe(403);
    expect((await post(mgrA, 'noTeamA', { teamIds: [tA, sTeam] })).status).toBe(403);
    expect(await prisma.projectExtraTeam.count({ where: { projectId: projects.noTeamA } })).toBe(0);
    expect((await choices(admin, 'noTeamA')).body.data.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining([tA, tB]));
    expect((await post(mgrA, 'noTeamA', { teamId: tA, projectTypeId: randomUUID() })).status).toBe(400);
    expect((await post(mgrA, 'noTeamA', { teamId: 'x' })).status).toBe(400);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projects.noTeamA } })).teamId).toBeNull();
  });

  it('assigns through the change-team action: team, type, history and audit', async () => {
    const res = await post(mgrA, 'noTeamA', { teamId: tA, projectTypeId: typeId });
    expect(res.status).toBe(200);
    // ADR 0157: with a team the list still holds every Operation team; moving the main team needs a confirm.
    expect((await choices(mgrA, 'noTeamA')).body.data.find((t: { id: string }) => t.id === tA)).toEqual({ id: tA, name: `Flow team A ${tag}`, leader: expect.any(String), selected: true, removable: true });
    expect((await post(mgrA, 'noTeamA', { teamId: tB })).status).toBe(409);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orders.noTeamA }, select: { deliveredByTeamId: true, projectTypeId: true, project: { select: { teamId: true, serviceLineId: true } } } });
    expect(o).toEqual({ deliveredByTeamId: tA, projectTypeId: typeId, project: { teamId: tA, serviceLineId: lineA } });
    expect(await prisma.workEvent.count({ where: { projectId: projects.noTeamA, type: 'TEAM_CHANGED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: projects.noTeamA, actorId: mgrA.id } })).toBeGreaterThan(0);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders.noTeamA, actorId: mgrA.id } })).toBeGreaterThan(0);
    const row = (await list(leadA, { tab: 'all', status: 'needsMember' })).data.find((r) => r.projectId === projects.noTeamA);
    expect(row).toMatchObject({ step: 'MEMBER', withPerson: { id: leadA.id } });

    // An order whose line cannot be known: the Super Admin alone (2026-12-30); a Manager is refused.
    expect((await post(mgrB, 'noTeamUnknown', { teamId: tB })).status).toBe(403);
    expect((await post(admin, 'noTeamUnknown', { teamId: tB })).status).toBe(200);
    expect((await post(admin, 'needMember', { teamId: tB })).status).toBe(409);
    expect((await post(admin, 'needMember', { teamId: tB, confirmMainChange: true })).status).toBe(200);
    expect(await seen(mgrB)).toEqual(['needMember', 'noTeamUnknown', 'teamB']);
    // A delivered order is closed.
    expect((await post(admin, 'delivered', { teamId: tB })).status).toBe(409);
  });

  it('an order whose Delivered By is no portal team waits for a team, and giving it one leaves the client’s other orders alone', async () => {
    await project('twoTeams', { teamId: tA, serviceLineId: lineA, profile: 'free', assigneeId: memA.id });
    await prisma.project.update({ where: { id: projects.twoTeams }, data: { profileName: `FL_FREE_${tag}` } });
    const key = `FL-${tag}-unknown-team`;
    orders.unknown = (await prisma.order.create({ data: { projectId: projects.twoTeams, orderKey: key, orderNumber: key, kamStatus: 'WIP', deliveredBy: 'No such team | Someone', deadlineAt: new Date(Date.now() + DAY) }, select: { id: true } })).id;

    for (const who of [admin, mgrA]) {
      const row = (await list(who, { status: 'needsTeam' })).data.find((r) => r.orderId === orders.unknown);
      expect(row).toMatchObject({ status: 'needsTeam', team: null, profile: `fl_free_${tag}` });
    }
    expect((await list(admin, { tab: 'all', teamId: tA })).data.map((r) => r.orderId)).not.toContain(orders.unknown);
    expect((await post(leadA, 'unknown', { teamId: tA })).status).toBe(403);

    // The project's own team may be the right one too, and only this order takes it.
    expect((await post(mgrA, 'unknown', { teamId: tA })).status).toBe(200);
    expect((await post(admin, 'unknown', { teamId: tA })).status).toBe(400);
    const both = await prisma.order.findMany({ where: { projectId: projects.twoTeams }, orderBy: { createdAt: 'asc' }, select: { deliveredByTeamId: true, assigneeId: true } });
    expect(both).toEqual([{ deliveredByTeamId: tA, assigneeId: memA.id }, { deliveredByTeamId: tA, assigneeId: null }]);
    expect(await prisma.workEvent.count({ where: { orderId: orders.unknown, type: 'TEAM_CHANGED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders.unknown, actorId: mgrA.id } })).toBe(1);
  });

  it('Mark as sent: leaves Ready to send, closes Request delivery, and a new QC pass asks for it again', async () => {
    const orderId = (await prisma.order.findFirstOrThrow({ where: { projectId: projects.send }, select: { id: true } })).id;
    const ticket = await prisma.ticket.create({ data: { projectId: projects.send, orderId, type: 'REQUEST_DELIVERY', ownerSide: 'SALES' } });
    const mark = () => request(app).post(`/api/v1/work/projects/${projects.send}/turn`).set(auth(sMem.id)).send({ action: 'SENT_TO_CLIENT', proof: { key: `SENT_PROOF/${sMem.id}/${randomUUID()}-sent.png`, name: 'sent.png', contentType: 'image/png', size: 2048 } });
    const overview = async () => (await request(app).get('/api/v1/flow/sales-overview').set(auth(sMem.id))).body.data;
    const page = async () => (await request(app).get(`/api/v1/flow/projects/${projects.send}`).set(auth(sMem.id))).body.data;
    // The last word in the thread is Sales' own, so it waits on Operation: the delivery can still be marked.
    await prisma.threadTurn.upsert({ where: { projectId: projects.send }, create: { projectId: projects.send, side: 'OPERATION', since: new Date() }, update: { side: 'OPERATION' } });
    expect(await page()).toMatchObject({ sent: false, yourTurn: true });

    const res = await mark();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await mark()).status).toBe(409);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('CLOSED');
    expect(await page()).toMatchObject({ status: 'readyToSend', sent: true, yourTurn: false, withPerson: null });
    expect(await overview()).toMatchObject({ readyToSend: 0, readyToSendList: [] });

    await prisma.workEvent.create({ data: { projectId: projects.send, orderId, type: 'QC_PASSED', actorId: leadA.id, meta: {} } });
    expect(await page()).toMatchObject({ sent: false, yourTurn: true });
    expect((await overview()).readyToSend).toBe(1);
  });

  it('a maintenance order made in the portal ends when Sales marks it as sent, since no sheet row can', async () => {
    await project('upkeep', { teamId: tA, stage: 'DELIVERY_REQUESTED', status: 'MAINTENANCE', assigneeId: memA.id, profile: 'held' });
    await prisma.order.update({ where: { id: orders.upkeep }, data: { kamStatus: 'MAINTENANCE' } });
    await prisma.threadTurn.create({ data: { projectId: projects.upkeep, side: 'SALES', since: new Date() } });
    expect(await seen(sMem)).toContain('upkeep');
    const res = await request(app).post(`/api/v1/work/projects/${projects.upkeep}/turn`).set(auth(sMem.id)).send({ action: 'SENT_TO_CLIENT', proof: { key: `SENT_PROOF/${sMem.id}/${randomUUID()}-sent.png`, name: 'sent.png', contentType: 'image/png', size: 2048 } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(names((await list(sMem, { tab: 'delivered' })).data)).toEqual(['upkeep']);
  });

  it('a member of the project’s Operation team may move its issue to any status; Sales may not', async () => {
    const issue = await prisma.issueEntry.findFirstOrThrow({ where: { projectId: projects.checklist }, select: { id: true, version: true } });
    const set = (who: { id: string }, status: string) => request(app).post(`/api/v1/issues/${issue.id}/status`).set(auth(who.id)).send({ status, note: 'Started work', version: issue.version, attachments: [] });
    const choices = async (who: { id: string }) =>
      (await request(app).get('/api/v1/work/issues?filter=open').set(auth(who.id))).body.data.items.find((i: { id: string }) => i.id === issue.id)?.statusChoices;
    for (const who of [sMem, sLead]) expect([403, 404]).toContain((await set(who, 'RESOLVED')).status);
    expect(await choices(memA)).toEqual(expect.arrayContaining(['WIP', 'RESOLVED', 'CANCELLED', 'DISPUTE']));
    expect(await choices(leadA)).toEqual(expect.arrayContaining(['WIP', 'RESOLVED']));
    const res = await set(memA, 'WIP');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const page = async (who: { id: string }) => (await request(app).get(`/api/v1/flow/projects/${projects.checklist}`).set(auth(who.id))).body.data;
    expect(await choices(memA)).toContain('RESOLVED');
    expect(await choices(leadA)).toContain('RESOLVED');
    expect(await page(memA)).toMatchObject({ nextStep: 'Fix the issue', yourTurn: true });
    const shown = (await request(app).get('/api/v1/work/issues?filter=open').set(auth(memA.id))).body.data.items.find((i: { id: string }) => i.id === issue.id);
    expect(shown.statusChanges).toEqual([{ to: 'WIP', by: { id: memA.id, fullName: `MemA ${tag}` }, at: expect.any(String) }]);

    // A member sees the issues of their own projects only, open and resolved; a team mate sees none of them.
    const listed = async (who: { id: string }, filter: string) =>
      (await request(app).get(`/api/v1/work/issues?filter=${filter}`).set(auth(who.id))).body.data.items.some((i: { id: string }) => i.id === issue.id);
    expect([await listed(memA, 'open'), await listed(memA2, 'open')]).toEqual([true, false]);
    expect((await request(app).get(`/api/v1/issues/${issue.id}`).set(auth(memA2.id))).status).toBe(404);
    await prisma.issueEntry.update({ where: { id: issue.id }, data: { status: 'RESOLVED' } });
    expect([await listed(memA, 'resolved'), await listed(memA2, 'resolved')]).toEqual([true, false]);
  });
});

// ADR 0157: any Operations Manager may give an order to another Manager's team; only that team's side picks its members
// and only its Manager (or the Super Admin) removes it.
describe('cross-manager teams', () => {
  let leadB: U, memB: U;
  beforeAll(async () => {
    [leadB, memB] = await Promise.all([mk('LeadB'), mk('MemberB')]);
    await prisma.membership.createMany({ data: [{ userId: leadB.id, unitId: tB, position: 'HEAD' }, { userId: memB.id, unitId: tB }] });
    invalidateOrgTree();
    await project('cross', { teamId: tA });
  });
  const give = (who: U, body: Record<string, unknown>) => request(app).post(`/api/v1/flow/orders/${orders.cross}/team`).set(auth(who.id)).send(body);
  const assignList = (who: U) => request(app).get(`/api/v1/work/orders/${orders.cross}/assign-list`).set(auth(who.id));
  const assign = (who: U, assigneeIds: string[]) => request(app).post(`/api/v1/work/orders/${orders.cross}/assign`).set(auth(who.id)).send({ assigneeIds });

  it("A gives the order to B's team; B and B's Lead see it and assign B's members; A can't tick B's members or remove B's team", async () => {
    expect((await give(mgrA, { teamIds: [tA, tB] })).status).toBe(200);
    expect(await prisma.projectExtraTeam.count({ where: { projectId: projects.cross, teamId: tB } })).toBe(1);

    // A sees only team A's members; team B is a header only.
    const a = await assignList(mgrA);
    expect(a.status).toBe(200);
    expect(a.body.data.groups.map((g: { teamId: string }) => g.teamId)).toEqual([tA]);
    expect(a.body.data.otherTeams).toEqual([{ teamId: tB, teamName: `Flow team B ${tag}`, main: false }]);
    expect((await assign(mgrA, [memB.id])).status).toBe(403);

    for (const who of [mgrB, leadB]) {
      const b = await assignList(who);
      expect(b.status).toBe(200);
      expect(b.body.data.groups.map((g: { teamId: string }) => g.teamId)).toEqual([tB]);
      expect(b.body.data.otherTeams).toEqual([{ teamId: tA, teamName: `Flow team A ${tag}`, main: true }]);
    }
    expect((await assign(leadB, [memB.id])).status).toBe(200);
    expect((await prisma.orderAssignee.findMany({ where: { orderId: orders.cross }, select: { userId: true } })).map((r) => r.userId)).toEqual([memB.id]);

    // The picker says which team A may not drop; the Super Admin may drop any.
    const removable = async (who: U) => {
      const res = await request(app).get('/api/v1/flow/team-choices').query({ orderId: orders.cross }).set(auth(who.id));
      return (res.body.data as { id: string; removable: boolean }[]).find((t) => t.id === tB)?.removable;
    };
    expect(await removable(mgrA)).toBe(false);
    expect(await removable(admin)).toBe(true);

    // A can't remove B's team; B can.
    expect((await give(mgrA, { teamIds: [tA] })).status).toBe(403);
    expect(await prisma.projectExtraTeam.count({ where: { projectId: projects.cross, teamId: tB } })).toBe(1);
  });
});
