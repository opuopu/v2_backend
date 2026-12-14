import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-281 / ADR 0060 §5.4: Ops actions go to the profile's current holder and the Sales Lead; Leads are silent by
// default; Managers hear escalations only; Super Admin hears nothing; mute and live list updates are kept.

const seen = vi.hoisted(() => ({
  pushes: [] as { userIds: string[]; title: string }[],
  events: [] as { userIds: string[]; event: Record<string, unknown> }[],
}));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const cast = async (userIds: string[], event: Record<string, unknown>) => {
    seen.events.push({ userIds, event });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: cast, broadcastStrict: cast, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async (userIds: string[], notice: { title: string }) => {
    seen.pushes.push({ userIds, title: notice.title });
  },
}));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { getWaitingHours } from '../../src/lib/appSettings';
import { prisma } from '../../src/lib/prisma';
import { leadSoundKey } from '../../src/modules/Notification/notification.delivery';
import { noticeAudience, noticeProjectSelect } from '../../src/modules/Work/work.notify';
import { sendWaitingAlerts } from '../../src/modules/Work/work.waiting';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HR-${tag}-${name}`, fullName: name, email: `hr-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
type Row = { recipientId: string; payload: { delivery?: string } };
const rows = async (type: string, itemId: string): Promise<Row[]> =>
  (await prisma.notification.findMany({ where: { type, payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true, payload: true } })) as Row[];
const ids = (r: Row[]) => r.map((x) => x.recipientId).sort();
const classOf = (r: Row[], u: U) => r.find((x) => x.recipientId === u.id)?.payload.delivery;
const pushedTo = () => seen.pushes.flatMap((p) => p.userIds);
const noticeEvent = () => seen.events.find((e) => e.event.type === 'notification')?.event;
const changedFor = () => seen.events.filter((e) => e.event.type === 'work_changed').flatMap((e) => e.userIds);

// Ops: Rakib member, Imran team Lead, Mona service line Head (Manager).
// Sales: Nadia and Tanvir members, Lina team Lead, Sami service line Head (Manager). Boss: Super Admin on both teams.
let rakib: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, sami: U, boss: U;
const units: string[] = [];
let harbor = '';
let profileId = '';
let shiftId = '';
let sourceId = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const id = (await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

/** Ends the profile's open hold (as a take over) and gives it to `u`, or leaves nobody holding. */
const holdBy = async (u: U | null) => {
  const now = new Date();
  await prisma.profileHold.updateMany({ where: { profileId, endedAt: null }, data: { endedAt: now, endedReason: 'TAKEN_OVER' } });
  if (!u) return;
  await prisma.shiftSession.updateMany({ where: { userId: u.id, endedAt: null }, data: { endedAt: now, endedReason: 'END_SHIFT' } });
  const session = await prisma.shiftSession.create({ data: { userId: u.id, shiftId, startedAt: now, plannedEndAt: new Date(now.getTime() + 8 * 3600_000) }, select: { id: true } });
  await prisma.profileHold.create({ data: { profileId, userId: u.id, shiftId, shiftSessionId: session.id, startedAt: now } });
};

beforeAll(async () => {
  [rakib, imran, mona, nadia, tanvir, lina, sami] = await Promise.all(['Rakib', 'Imran', 'Mona', 'Nadia', 'Tanvir', 'Lina', 'Sami'].map((n) => mk(n)));
  boss = await mk('Boss', { systemRole: 'SUPER_ADMIN' });
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: boss.id, unitId: crafters },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: sami.id, unitId: salesLine, position: 'HEAD' },
      { userId: boss.id, unitId: teamA },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `hr_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  shiftId = (await prisma.shift.create({ data: { name: `HR shift ${tag}`, startTime: '09:00', endTime: '17:00' }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `hr ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `HR-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `hr_${tag}_a`, profileId, clientUserId: `Harbor ${tag}`,
        name: `Harbor ${tag}`, deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  // T-294: Rakib reaches the project as the assignee of its current order (Ops members see only linked projects).
  const order = await prisma.order.create({ data: { projectId: harbor, orderKey: `HR-${tag}-1`, orderNumber: `HR-${tag}-1`, kamStatus: 'WIP', assigneeId: rakib.id, assignedAt: new Date() }, select: { id: true } });
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order.id } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `HR-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: userIds.map(leadSoundKey) } } });
  await prisma.projectMute.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.profileHold.deleteMany({ where: { profileId } });
  await prisma.shiftSession.deleteMany({ where: { shiftId } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `HR-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(() => {
  seen.pushes = [];
  seen.events = [];
});

describe('Ops action on a project', () => {
  it('with a holder: the holder (loud) and the Sales Lead (silent: row and count, no push); nobody else', async () => {
    await holdBy(nadia);
    const res = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Draft is up' });
    expect(res.status).toBe(200);
    const got = await rows('WORK_ITEM_NEW', res.body.data.itemId);
    expect(ids(got)).toEqual([nadia.id, lina.id].sort());
    expect(classOf(got, nadia)).toBe('normal');
    expect(classOf(got, lina)).toBe('silent');
    expect(pushedTo()).toEqual([nadia.id]);
    expect(noticeEvent()).toMatchObject({ silentFor: [lina.id] });
    // Counts still reach the Sales Managers as a live list update; T-282: not members who do not hold the profile.
    expect(changedFor()).toContain(sami.id);
    expect(changedFor()).not.toContain(tanvir.id);
  });

  it('with nobody holding: the Sales Lead only, with sound and push ("Nobody holding")', async () => {
    await holdBy(null);
    const res = await post(rakib, `/projects/${harbor}/items`, { kind: 'ASK_FEEDBACK' });
    expect(res.status).toBe(200);
    const got = await rows('WORK_ITEM_NEW', res.body.data.itemId);
    expect(ids(got)).toEqual([lina.id]);
    expect(classOf(got, lina)).toBe('normal');
    expect(pushedTo()).toEqual([lina.id]);
  });

  it('after a take over the later Ops reply goes to the new holder, not the one who held it when the item was written', async () => {
    await holdBy(nadia);
    const itemId = (await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Logo please' })).body.data.itemId;
    await holdBy(tanvir);
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'ACKNOWLEDGED' })).status).toBe(200);
    expect(ids(await rows('WORK_STATUS_CHANGED', itemId))).toEqual([tanvir.id, lina.id].sort());
    const reply = await post(imran, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Logo done' });
    expect(ids(await rows('WORK_ITEM_NEW', reply.body.data.itemId))).toEqual([tanvir.id, lina.id].sort());
  });

  it('a muted project stays muted: the holder keeps the row but gets no push', async () => {
    await holdBy(nadia);
    await prisma.projectMute.create({ data: { userId: nadia.id, projectId: harbor } });
    try {
      const res = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Muted one' });
      expect(ids(await rows('WORK_ITEM_NEW', res.body.data.itemId))).toContain(nadia.id);
      expect(pushedTo()).not.toContain(nadia.id);
    } finally {
      await prisma.projectMute.deleteMany({ where: { userId: nadia.id, projectId: harbor } });
    }
  });
});

describe('the Lead sound setting', () => {
  const api = (as: U) => ({
    get: () => request(app).get('/api/v1/users/me/settings').set(auth(as.id)),
    patch: (body: object) => request(app).patch('/api/v1/users/me/notification-settings').set(auth(as.id)).send(body),
  });

  it('is off by default, changes only for the caller, and makes the Lead loud', async () => {
    expect((await api(lina).get()).body.data).toMatchObject({ leadSoundAll: false });
    const res = await api(lina).patch({ leadSoundAll: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ leadSoundAll: true });
    expect((await api(imran).get()).body.data).toMatchObject({ leadSoundAll: false });
    expect((await api(lina).patch({ leadSoundAll: 'yes' })).status).toBe(400);
    try {
      await holdBy(nadia);
      const sent = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Loud lead' });
      const got = await rows('WORK_ITEM_NEW', sent.body.data.itemId);
      expect(classOf(got, lina)).toBe('normal');
      expect(pushedTo().sort()).toEqual([nadia.id, lina.id].sort());
    } finally {
      expect((await api(lina).patch({ leadSoundAll: false })).body.data).toMatchObject({ leadSoundAll: false });
    }
  });
});

describe('Sales action (T-294: the order assignee and the Ops Lead)', () => {
  it('reaches the assignee loud and the Ops Lead silent; no Manager, no Super Admin, no Sales person', async () => {
    await holdBy(nadia);
    const res = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'New brief' });
    expect(res.status).toBe(200);
    const got = await rows('WORK_ITEM_NEW', res.body.data.itemId);
    expect(ids(got)).toEqual([rakib.id, imran.id].sort());
    expect(classOf(got, imran)).toBe('silent');
    expect(pushedTo()).toEqual([rakib.id]);
    // The Ops Manager is left out of the notice but still sees the list change.
    expect(changedFor()).toContain(mona.id);
  });
});

describe('Managers and Super Admin', () => {
  it('a Manager gets no ordinary notice from either side, only the Ops Manager a ticket (ADR 0077); Super Admin none at all', async () => {
    await holdBy(nadia);
    const a = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'One update' });
    const b = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' });
    const plain = ids(await rows('WORK_ITEM_NEW', a.body.data.itemId));
    for (const u of [mona, sami, boss]) expect(plain).not.toContain(u.id);
    const ticket = ids(await rows('WORK_ITEM_NEW', b.body.data.itemId));
    expect(ticket).toContain(mona.id);
    for (const u of [sami, boss]) expect(ticket).not.toContain(u.id);
  });

  it('escalations reach Managers and the Lead loudly; Sales members without a hold still get nothing', async () => {
    await holdBy(nadia);
    const hours = await getWaitingHours();
    const old = new Date(Date.now() - (hours + 1) * 3600_000);
    const fromOps = (
      await prisma.workItem.create({
        data: { projectId: harbor, fromSide: 'OPERATION', kind: 'WORK_UPDATE', body: 'old', status: 'NEW', createdById: rakib.id, createdAt: old },
        select: { id: true },
      })
    ).id;
    await sendWaitingAlerts(new Date(), { projectIds: [harbor] });
    const got = await rows('WORK_WAITING', fromOps);
    expect(ids(got)).toEqual(expect.arrayContaining([lina.id, sami.id]));
    for (const u of [tanvir, rakib, imran, mona, boss]) expect(ids(got)).not.toContain(u.id);
    expect(classOf(got, lina)).toBe('escalation');
    expect(classOf(got, sami)).toBe('escalation');
    expect(pushedTo()).toEqual(expect.arrayContaining([lina.id, sami.id]));
  });
});

describe('system events addressed to both sides (new order)', () => {
  it('skip the importer; the Sales side is holder and Lead, the Ops side the last assignee and the Lead', async () => {
    await holdBy(nadia);
    const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
    const tree = await getOrgTree();
    const { delivery } = await noticeAudience(prisma, tree, p, ['OPERATION', 'SALES'], null, nadia.id, { type: 'ORDER_ADDED' });
    // ADR 0077: the Ops Manager hears of a new order too.
    expect([...delivery.keys()].sort()).toEqual([rakib.id, imran.id, lina.id, mona.id].sort());
    const other = await noticeAudience(prisma, tree, p, ['OPERATION', 'SALES'], null, rakib.id, { type: 'ORDER_ADDED' });
    expect([...other.delivery.keys()].sort()).toEqual([nadia.id, imran.id, lina.id, mona.id].sort());
  });
});
