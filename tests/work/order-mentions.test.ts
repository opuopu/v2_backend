import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0159: @mentions in an order thread.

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
import { dropHolds, holdProfile } from '../helpers/hold';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MN-${tag}-${name}`, fullName: name, email: `mn-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let nusrat: U, sumaiya: U, imran: U, lina: U, nadia: U, admin: U, farhan: U, rafi: U, tania: U, gone: U, karim: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let crafters = '';
let pixel = '';
let harbor = '';
let profile = '';
let order = '';
let sourceId = '';
let opsLine = '';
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
  [nusrat, sumaiya, imran, lina, nadia, admin, farhan, rafi, tania, gone, karim] = await Promise.all([
    mk('Nusrat'), mk('Sumaiya'), mk('Imran'), mk('Lina'), mk('Nadia'), mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Farhan'),
    mk('Rafi'), mk('Tania'), mk('Gone', { accountStatus: 'BLOCKED' }), mk('Karim'),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  opsLine = await unit('Web line', 'SERVICE_LINE', ops);
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  pixel = await unit('Pixel Forge', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const salesTeam = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: nusrat.id, unitId: pixel },
      { userId: farhan.id, unitId: pixel, position: 'HEAD' },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
      { userId: nadia.id, unitId: salesTeam },
      { userId: rafi.id, unitId: crafters },
      { userId: gone.id, unitId: crafters },
      { userId: tania.id, unitId: salesTeam },
      { userId: karim.id, unitId: opsLine, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profileName = `mn_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: salesTeam }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mn ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `MN-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor Bakery ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `MN-${tag}-1`, orderNumber: `MN-${tag}-1`, kamStatus: 'WIP', deadlineAt: new Date('2027-02-20T12:00:00.000Z'), startDate: new Date('2026-12-01') }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MN-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = (await prisma.project.findMany({ where: { sourceId }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: projectIds } }, select: { id: true } })).map((o) => o.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: orderIds } } });
  await prisma.auditLog.deleteMany({ where: { entity: 'PROJECT', entityId: { in: projectIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectMute.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: projectIds } }, data: { currentOrderId: null } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectAssignee.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});


beforeEach(async () => {
  await prisma.orderAssignee.deleteMany({ where: { orderId: order } });
  await prisma.orderAssignee.createMany({ data: [nusrat, sumaiya, gone].map((u, n) => ({ orderId: order, userId: u.id, assignedAt: new Date(Date.UTC(2026, 11, 1, n)) })) });
  await prisma.order.update({ where: { id: order }, data: { assigneeId: nusrat.id, assignedAt: new Date(Date.UTC(2026, 11, 1)) } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.projectMute.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { projectId: harbor } });
  sent.length = 0;
});

const say = (as: U, body: string) => request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send({ kind: 'WORK_UPDATE', body });
const mentionsOf = async (itemId: string) =>
  (await prisma.notification.findMany({ where: { itemId, type: 'ORDER_MENTION' }, select: { recipientId: true } })).map((n) => n.recipientId).sort();
const ordinary = async (itemId: string) =>
  (await prisma.notification.findMany({ where: { itemId, type: 'WORK_ITEM_NEW' }, select: { recipientId: true } })).map((n) => n.recipientId);
const onOrder = () => [nusrat, sumaiya, imran, karim, nadia, lina];

describe('people on this order', () => {
  it('lists exactly the members, Lead, Manager, active Sales, Sales Lead and Super Admins', async () => {
    const res = await request(app).get(`/api/v1/work/projects/${harbor}/mention-people`).set(auth(nusrat.id));
    expect(res.status).toBe(200);
    const people = res.body.data.people as { id: string; role: string }[];
    const mine = people.filter((p) => p.role !== 'SUPER_ADMIN');
    expect(mine.map((p) => [p.id, p.role])).toEqual([
      [nusrat.id, 'MEMBER'], [sumaiya.id, 'MEMBER'], [imran.id, 'LEAD'], [karim.id, 'MANAGER'], [nadia.id, 'SALES'], [lina.id, 'SALES_LEAD'],
    ]);
    const ids = people.map((p) => p.id);
    expect(ids).toContain(admin.id);
    for (const u of [rafi, tania, gone]) expect(ids).not.toContain(u.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(res.body.data.canMentionAll).toBe(true);
  });

  it('refuses a person who cannot read the thread', async () => {
    const res = await request(app).get(`/api/v1/work/projects/${harbor}/mention-people`).set(auth(tania.id));
    expect(res.status).toBe(403);
  });
});

describe('mentions in a post', () => {
  it('notifies the mentioned person once and nobody else, instead of the ordinary notice', async () => {
    const res = await say(nadia, `Please check the logo <@${nusrat.id}> and <@${nusrat.id}> today`);
    expect(res.status).toBe(200);
    const item = res.body.data.items[0];
    expect(await mentionsOf(item.id)).toEqual([nusrat.id]);
    expect(await ordinary(item.id)).not.toContain(nusrat.id);
    expect(item.mentions).toEqual([{ id: nusrat.id, name: 'Nusrat', onOrder: true }]);
    const row = await prisma.notification.findFirst({ where: { itemId: item.id, type: 'ORDER_MENTION' }, select: { payload: true } });
    expect((row!.payload as { body: string }).body).toBe('Please check the logo @Nusrat and @Nusrat today');
  });

  it('gives a reply quote its mentions and @Name text', async () => {
    const first = await say(nadia, `Logo question for <@${nusrat.id}> here`);
    const res = await request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(nusrat.id)).send({ kind: 'WORK_UPDATE', body: 'Yes I will check', replyToId: first.body.data.items[0].id });
    expect(res.status).toBe(200);
    const quote = res.body.data.items[0].replyTo;
    expect(quote.body).toBe('Logo question for @Nusrat here');
    expect(quote.mentions).toEqual([{ id: nusrat.id, name: 'Nusrat', onOrder: true }]);
  });

  it('still notifies a person who muted the project', async () => {
    await prisma.projectMute.create({ data: { userId: sumaiya.id, projectId: harbor } });
    const res = await say(nadia, `New brief is in <@${sumaiya.id}> have a look`);
    expect(res.status).toBe(200);
    expect(await mentionsOf(res.body.data.items[0].id)).toEqual([sumaiya.id]);
  });

  it('rejects a person who is not on the order, and self-mention notifies nothing', async () => {
    const bad = await say(nadia, `Can you look <@${rafi.id}> at this`);
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe('You can only mention people on this order');
    const self = await say(nadia, `Note to myself <@${nadia.id}> for later`);
    expect(self.status).toBe(200);
    expect(await mentionsOf(self.body.data.items[0].id)).toEqual([]);
  });

  it('lets a member use @all: everyone on the order gets one notice, the sender none', async () => {
    const res = await say(sumaiya, 'Heads up <@all> the draft is ready');
    expect(res.status).toBe(200);
    const got = await mentionsOf(res.body.data.items[0].id);
    const others = onOrder().filter((u) => u.id !== sumaiya.id).map((u) => u.id);
    for (const id of others) expect(got.filter((g) => g === id)).toHaveLength(1);
    expect(got).toContain(admin.id);
    expect(got).not.toContain(sumaiya.id);
    for (const u of [rafi, tania, gone, farhan]) expect(got).not.toContain(u.id);
    expect(new Set(got).size).toBe(got.length);
  });

  it('on edit notifies only the newly added names', async () => {
    const res = await say(nadia, `First version for <@${nusrat.id}> to read`);
    const id = res.body.data.items[0].id;
    const edit = await request(app).post(`/api/v1/work/items/${id}/edit`).set(auth(nadia.id)).send({ body: `First version for <@${nusrat.id}> and <@${imran.id}> to read` });
    expect(edit.status).toBe(200);
    expect(await mentionsOf(id)).toEqual([nusrat.id, imran.id].sort());
    const again = await request(app).post(`/api/v1/work/items/${id}/edit`).set(auth(nadia.id)).send({ body: `First version for <@${imran.id}> to read` });
    expect(again.status).toBe(200);
    expect(await mentionsOf(id)).toEqual([nusrat.id, imran.id].sort());
    expect((await prisma.workItem.findUnique({ where: { id }, select: { mentionIds: true } }))!.mentionIds).toEqual([imran.id]);
  });
});

describe('Messages list', () => {
  it('shows unread mentions, filters by them and clears when the thread is opened or the message deleted', async () => {
    const res = await say(nadia, `Need your eyes here <@${imran.id}> please`);
    const id = res.body.data.items[0].id;
    const list = async () => (await request(app).get('/api/v1/work/messages?tab=all&mentions=1&limit=100').set(auth(imran.id))).body;
    let body = await list();
    expect(body.data.find((r: { projectId: string }) => r.projectId === harbor)?.unreadMentions).toBe(1);
    expect(body.meta.unreadMentions).toBeGreaterThanOrEqual(1);
    await request(app).get(`/api/v1/work/projects/${harbor}`).set(auth(imran.id));
    body = await list();
    expect(body.data.find((r: { projectId: string }) => r.projectId === harbor)).toBeUndefined();
    const second = await say(nadia, `One more thing <@${imran.id}> to check`);
    body = await list();
    expect(body.data.find((r: { projectId: string }) => r.projectId === harbor)?.unreadMentions).toBe(1);
    await prisma.workItem.update({ where: { id: second.body.data.items[0].id }, data: { cancelledAt: new Date() } });
    body = await list();
    expect(body.data.find((r: { projectId: string }) => r.projectId === harbor)).toBeUndefined();
    expect(id).toBeTruthy();
  });

  it('shows mentions as @Name in the last message text', async () => {
    await say(nadia, `Ping <@${nusrat.id}> about the fonts`);
    const body = (await request(app).get('/api/v1/work/messages?tab=all&limit=100').set(auth(imran.id))).body;
    expect(body.data.find((r: { projectId: string }) => r.projectId === harbor)?.last.text).toBe('Ping @Nusrat about the fonts');
  });
});
