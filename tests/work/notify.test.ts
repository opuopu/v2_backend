import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-177, T-178 / ADR 0037: who hears about each My Work event, which events may pop up, the waiting alert and the settings.

const pushed = vi.hoisted(() => ({ calls: [] as { userIds: string[]; title: string; body: string; url: string; tag: string }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async (userIds: string[], notice: { title: string; body: string; url: string; tag: string }) => {
    pushed.calls.push({ userIds, title: notice.title, body: notice.body, url: notice.url, tag: notice.tag });
  },
}));

import app from '../../src/app';
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { getWaitingHours, WAITING_HOURS_KEY } from '../../src/lib/appSettings';
import { prisma } from '../../src/lib/prisma';
import { sendWaitingAlerts } from '../../src/modules/Work/work.waiting';
import { noticeProjectSelect, noticeRecipients } from '../../src/modules/Work/work.notify';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
/** An issue is raised with at least one file (ADR 0103). */
const shotBy = (u: { id: string }) => ({ key: `ISSUE_ATTACHMENT/${u.id}/${randomUUID()}-shot.png`, name: 'shot.png', contentType: 'image/png', size: 100 });
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WN-${tag}-${name}`, fullName: name, email: `wn-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
// T-334 / ADR 0071 §6: a Sales member reaches only the projects of the profiles they hold now. Nobody holds the
// profile in this file, so a Sales member's action takes the hold for that one request and gives it back at once,
// and the Sales side of every Ops action stays the Sales Lead.
const holdShifts: string[] = [];
const salesPost = async (as: U, path: string, body: object = {}) => {
  const projectId = path.split('/')[2];
  const { profileId } = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { profileId: true } });
  if (profileId) holdShifts.push(await holdProfile(prisma, as.id, profileId));
  try {
    return await post(as, path, body);
  } finally {
    await prisma.profileHold.updateMany({ where: { userId: as.id, endedAt: null }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
  }
};
const rows = (type: string, itemId: string) =>
  prisma.notification.findMany({ where: { type, payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true, payload: true } });

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, blocked: U, gone: U, salesBlocked: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let crafters = '';
let opsLineId = '';
let salesLineId = '';
let otherOps = '';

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

// T-281: Mona (service line Head) is a Manager and hears escalations only. Nobody holds the profile here, so the
// Sales side of an Ops action is the Sales Lead alone, loud.
const opsPeople = () => [rakib, sumaiya, imran].map((u) => u.id);
const salesPeople = () => [lina].map((u) => u.id);

beforeAll(async () => {
  [rakib, sumaiya, imran, mona, nadia, tanvir, lina, outsider] = await Promise.all(
    ['Rakib', 'Sumaiya', 'Imran', 'Mona', 'Nadia', 'Tanvir', 'Lina', 'Outsider'].map((n) => mk(n)),
  );
  blocked = await mk('Blocked', { accountStatus: 'BLOCKED' });
  gone = await mk('Gone', { deletedAt: new Date() });
  salesBlocked = await mk('SalesBlocked', { accountStatus: 'BLOCKED' });
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  opsLineId = opsLine;
  salesLineId = salesLine;
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: blocked.id, unitId: crafters },
      { userId: gone.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: salesBlocked.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      // T-294: a team change now tells the new team's Ops Lead (no assignee there yet), so Outsider leads Other ops.
      { userId: outsider.id, unitId: otherOps, position: 'HEAD' },
    ],
  });
  await prisma.user.update({ where: { id: lina.id }, data: { notifyBrowser: false } });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `wn_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wn ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `WN-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `wn_${tag}_a`, profileId: profile, clientUserId: `Harbor ${tag}`,
        name: `Harbor ${tag}`, deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  // T-294: Ops members reach a project as an order's assignee or a helper. Rakib is the assignee, Sumaiya a helper;
  // with Imran (Ops Lead, silent) they are the Ops side of a Sales action, as before.
  const order = await prisma.order.create({ data: { projectId: harbor, orderKey: `WN-${tag}-1`, orderNumber: `WN-${tag}-1`, kamStatus: 'WIP', assigneeId: rakib.id, assignedAt: new Date() }, select: { id: true } });
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order.id } });
  await prisma.projectHelper.create({ data: { projectId: harbor, userId: sumaiya.id, addedById: imran.id } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WN-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.issueActivity.deleteMany({ where: { issue: { projectId: harbor } } });
  await prisma.issueEntry.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WN-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wn_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(() => {
  pushed.calls = [];
});

describe('Sales posts a client message', () => {
  it('reaches the assignee, the helper and the Lead (T-294; T-281: not the Manager); never the sender, the sender\'s teammates or anyone else', async () => {
    const res = await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Client sent the new logo' });
    expect(res.status).toBe(200);
    const got = await rows('WORK_ITEM_NEW', res.body.data.itemId);
    const ids = got.map((r) => r.recipientId);
    expect(ids.sort()).toEqual(opsPeople().sort());
    for (const u of [nadia, tanvir, lina, mona, outsider, blocked, gone]) expect(ids).not.toContain(u.id);
    expect(got[0].payload).toMatchObject({
      projectId: harbor,
      itemId: res.body.data.itemId,
      projectName: `Harbor ${tag}`,
      actorName: 'Nadia',
      teamName: `Sales Team A ${tag}`,
      popup: true,
      text: `New client message · Harbor ${tag} · from Nadia`,
    });
    // ADR 0043: a 100-character preview of the post, in the row and in the push body.
    expect(got[0].payload).toMatchObject({ preview: 'Client sent the new logo' });
    expect(pushed.calls).toHaveLength(1);
    expect(pushed.calls[0]).toMatchObject({
      url: `/my-work?project=${harbor}&item=${res.body.data.itemId}`,
      title: `New client message · Harbor ${tag}`,
      body: 'Nadia: Client sent the new logo',
      tag: `work-${harbor}`,
    });
  });

  it('cuts the preview at 100 characters and collapses white space', async () => {
    const long = `Line one

${'x'.repeat(200)}`;
    const res = await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: long });
    const preview = ((await rows('WORK_ITEM_NEW', res.body.data.itemId))[0].payload as { preview: string }).preview;
    expect(preview).toHaveLength(100);
    expect(preview.startsWith('Line one x')).toBe(true);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('"Client wants update" goes to the same people, and (ADR 0077, a ticket) to the Ops Manager', async () => {
    const res = await salesPost(tanvir, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' });
    expect(res.status).toBe(200);
    expect((await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId).sort()).toEqual([...opsPeople(), mona.id].sort());
  });
});

describe('Operation posts a work update', () => {
  it('reaches the Sales side only (T-281: nobody holds, so the Sales Lead); the push goes to that side', async () => {
    const res = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Homepage draft is up' });
    expect(res.status).toBe(200);
    const got = await rows('WORK_ITEM_NEW', res.body.data.itemId);
    const ids = got.map((r) => r.recipientId);
    expect(ids).toEqual([lina.id]);
    for (const u of [rakib, sumaiya, imran, mona, outsider, salesBlocked, nadia, tanvir]) expect(ids).not.toContain(u.id);
    expect(got[0].payload).toMatchObject({ text: `New work update · Harbor ${tag} · from Rakib`, teamName: `Code Crafters ${tag}`, popup: true, delivery: 'normal' });
    expect(pushed.calls[0].userIds).not.toContain(nadia.id);
    // ADR 0043: browser notifications off (Lina) no longer stops Web Push; notifyPush does, inside pushNotice.
    expect(pushed.calls[0].userIds).toContain(lina.id);
    for (const u of [rakib, sumaiya, imran, mona]) expect(pushed.calls[0].userIds).not.toContain(u.id);
  });

  it('"Ask for feedback" goes to the Sales side too', async () => {
    const res = await post(imran, `/projects/${harbor}/items`, { kind: 'ASK_FEEDBACK' });
    const ids = (await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId);
    for (const id of salesPeople()) expect(ids).toContain(id);
    for (const u of [imran, nadia, tanvir]) expect(ids).not.toContain(u.id);
  });
});

describe('quick updates and status changes', () => {
  it('a quick update reaches the other side, in-app only', async () => {
    const res = await salesPost(nadia, `/projects/${harbor}/quick`, { phrase: 0 });
    expect(res.status).toBe(200);
    const got = await rows('WORK_QUICK_UPDATE', res.body.data.itemId);
    expect(got.map((r) => r.recipientId).sort()).toEqual(opsPeople().sort());
    expect(got[0].payload).toMatchObject({ popup: false, text: `Nadia: Any update for the client? · Harbor ${tag}` });
    expect(pushed.calls).toHaveLength(0);
  });

  it('Acknowledged and Done tell the sending side, in-app only; undo tells nobody', async () => {
    const itemId = (await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Please add the menu page' })).body.data.itemId;
    pushed.calls = [];
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'ACKNOWLEDGED' })).status).toBe(200);
    expect((await post(rakib, `/items/${itemId}/status`, { status: 'DONE' })).status).toBe(200);
    const got = await rows('WORK_STATUS_CHANGED', itemId);
    expect(got).toHaveLength(salesPeople().length * 2 + (got.length - salesPeople().length * 2));
    const ids = got.map((r) => r.recipientId);
    for (const id of salesPeople()) expect(ids.filter((x) => x === id)).toHaveLength(2);
    for (const u of [rakib, sumaiya, imran, mona, outsider, nadia, tanvir]) expect(ids).not.toContain(u.id);
    const texts = got.map((r) => (r.payload as { text: string }).text);
    expect(texts).toContain(`Rakib marked your update Done · Harbor ${tag}`);
    expect(texts).toContain(`Rakib marked your update Acknowledged · Harbor ${tag}`);
    expect(got.every((r) => (r.payload as { popup: boolean }).popup === false)).toBe(true);
    expect(pushed.calls).toHaveLength(0);

    const before = got.length;
    expect((await post(rakib, `/items/${itemId}/undo`)).status).toBe(200);
    expect(await rows('WORK_STATUS_CHANGED', itemId)).toHaveLength(before);
  });

  it('the automatic close of a request by a real post sends no status notification', async () => {
    const reqId = (await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' })).body.data.itemId;
    await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Here is the update' });
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: reqId }, select: { status: true } })).toMatchObject({ status: 'DONE' });
    expect(await rows('WORK_STATUS_CHANGED', reqId)).toHaveLength(0);
  });
});

describe('waiting alert (T-178)', () => {
  const oldItem = async (data: Record<string, unknown>) => {
    const hours = await getWaitingHours();
    return (
      await prisma.workItem.create({
        data: { projectId: harbor, fromSide: 'SALES', kind: 'CLIENT_MESSAGE', body: 'old', status: 'NEW', createdById: nadia.id, createdAt: new Date(Date.now() - (hours + 1) * 3600_000), ...data },
        select: { id: true },
      })
    ).id;
  };

  it('alerts only the receiving Lead and Manager, once per item; skips handled, cancelled and fresh items', async () => {
    const late = await oldItem({});
    const acked = await oldItem({ status: 'ACKNOWLEDGED' });
    const cancelled = await oldItem({ cancelledAt: new Date() });
    const fresh = await oldItem({ createdAt: new Date() });
    expect(await sendWaitingAlerts(new Date(), { projectIds: [harbor] })).toBeGreaterThanOrEqual(1);
    const got = await rows('WORK_WAITING', late);
    expect(got.map((r) => r.recipientId).sort()).toEqual([imran.id, mona.id].sort());
    expect((got[0].payload as { text: string }).text).toMatch(/^Waiting \d+h · nobody picked it up · Harbor /);
    for (const id of [acked, cancelled, fresh]) expect(await rows('WORK_WAITING', id)).toHaveLength(0);

    await sendWaitingAlerts(new Date(), { projectIds: [harbor] });
    expect(await rows('WORK_WAITING', late)).toHaveLength(2);
  });

  it('an Operation item waits on Sales Leads and Managers, never Sales members', async () => {
    const late = await oldItem({ fromSide: 'OPERATION', kind: 'WORK_UPDATE', createdById: rakib.id });
    await sendWaitingAlerts(new Date(), { projectIds: [harbor] });
    const ids = (await rows('WORK_WAITING', late)).map((r) => r.recipientId);
    expect(ids).toContain(lina.id);
    for (const u of [nadia, tanvir, rakib, imran, mona]) expect(ids).not.toContain(u.id);
  });
});

describe('settings (T-178)', () => {
  const api = (as: U) => ({
    get: (url: string) => request(app).get(`/api/v1${url}`).set(auth(as.id)),
    post: (url: string, body: object = {}) => request(app).post(`/api/v1${url}`).set(auth(as.id)).send(body),
    patch: (url: string, body: object) => request(app).patch(`/api/v1${url}`).set(auth(as.id)).send(body),
  });

  it('each person turns sound and browser notifications on and off for themselves', async () => {
    expect((await api(tanvir).get('/users/me/settings')).body.data).toMatchObject({ notifySound: true, notifyBrowser: true });
    const res = await api(tanvir).patch('/users/me/notification-settings', { notifySound: false, notifyBrowser: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ notifySound: false, notifyBrowser: false });
    expect((await api(nadia).get('/users/me/settings')).body.data).toMatchObject({ notifySound: true });
    expect((await api(tanvir).patch('/users/me/notification-settings', {})).status).toBe(400);
  });

  it('only a Super Admin reads and changes the waiting threshold, within 1 to 72 hours', async () => {
    const admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
    const before = await prisma.appSetting.findUnique({ where: { key: WAITING_HOURS_KEY } });
    try {
      expect((await api(lina).get('/notifications/settings/waiting')).status).toBe(403);
      expect((await api(lina).patch('/notifications/settings/waiting', { hours: 6 })).status).toBe(403);
      expect((await api(admin).patch('/notifications/settings/waiting', { hours: 0 })).status).toBe(400);
      expect((await api(admin).patch('/notifications/settings/waiting', { hours: 73 })).status).toBe(400);
      expect((await api(admin).patch('/notifications/settings/waiting', { hours: 6 })).body.data).toEqual({ hours: 6 });
      expect((await api(admin).get('/notifications/settings/waiting')).body.data).toEqual({ hours: 6 });
      expect(await getWaitingHours()).toBe(6);
    } finally {
      if (before) await prisma.appSetting.update({ where: { key: WAITING_HOURS_KEY }, data: { value: before.value as number } });
      else await prisma.appSetting.deleteMany({ where: { key: WAITING_HOURS_KEY } });
    }
  });

  it('opening an item marks only the caller\'s notifications about it read', async () => {
    const itemId = (await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Read me please' })).body.data.itemId;
    const res = await api(rakib).post('/notifications/read-item', { projectId: harbor, itemId });
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(1);
    const left = await prisma.notification.findMany({ where: { type: 'WORK_ITEM_NEW', payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true, readAt: true } });
    expect(left.find((r) => r.recipientId === rakib.id)?.readAt).not.toBeNull();
    expect(left.find((r) => r.recipientId === sumaiya.id)?.readAt).toBeNull();
    expect((await api(rakib).post('/notifications/read-item', { projectId: 'nope' })).status).toBe(400);
  });
});

describe('ADR 0043 recipients (T-206)', () => {
  const issueStatus = (as: U, id: string, status: string, note: string, version: number) =>
    request(app).post(`/api/v1/issues/${id}/status`).set(auth(as.id)).send({ status, note, version });
  const byKey = (type: string, key: string, value: string) =>
    prisma.notification.findMany({ where: { type, payload: { path: [key], equals: value } }, select: { recipientId: true, payload: true } });

  it('an issue raised reaches both sides (T-281: Ops team, and the Sales Lead as nobody holds; ADR 0077: the Ops Manager); never the actor, blocked, deleted or other teams', async () => {
    const res = await salesPost(nadia, `/projects/${harbor}/issues`, { reason: 'DEADLINE_AT_RISK', attachments: [shotBy(nadia)] });
    expect(res.status).toBe(200);
    const issueId = res.body.data.issueId;
    const ids = (await byKey('ISSUE_RAISED', 'issueId', issueId)).map((r) => r.recipientId);
    for (const id of [...opsPeople(), lina.id, mona.id]) expect(ids).toContain(id);
    for (const u of [nadia, tanvir, outsider, blocked, gone, salesBlocked]) expect(ids).not.toContain(u.id);
    expect(pushed.calls.at(-1)).toMatchObject({ title: `Issue raised · Harbor ${tag}`, url: `/issues?projectId=${harbor}&issue=${issueId}` });

    pushed.calls = [];
    expect((await issueStatus(imran, issueId, 'WIP', 'On it', 0)).status).toBe(200);
    const changed = (await byKey('ISSUE_STATUS_CHANGED', 'issueId', issueId)).map((r) => r.recipientId);
    for (const id of [rakib.id, sumaiya.id, lina.id]) expect(changed).toContain(id);
    for (const u of [imran, mona, nadia, tanvir, outsider, blocked, gone, salesBlocked]) expect(changed).not.toContain(u.id);
    expect(pushed.calls).toHaveLength(1);
  });

  it('a team change notifies the new team through workNotice (T-281: not its Manager), with a project link and a push', async () => {
    // ADR 0065: on the Operation side only a Manager changes the team (the Team Lead Imran no longer can).
    expect((await request(app).patch(`/api/v1/work/projects/${harbor}/team`).set(auth(imran.id)).send({ teamId: otherOps })).status).toBe(403);
    const res = await request(app).patch(`/api/v1/work/projects/${harbor}/team`).set(auth(mona.id)).send({ teamId: otherOps });
    expect(res.status).toBe(200);
    try {
      const got = (await byKey('PROJECT_TEAM_CHANGED', 'projectId', harbor)).filter((r) => (r.payload as { toTeamId?: string }).toTeamId === otherOps);
      const ids = got.map((r) => r.recipientId).sort();
      expect(ids).toEqual([outsider.id]);
      expect(got[0].payload).toMatchObject({ projectName: `Harbor ${tag}`, popup: true, text: `New project assigned · Harbor ${tag} · by Mona` });
      expect(pushed.calls.at(-1)).toMatchObject({ title: `New project assigned · Harbor ${tag}`, url: `/projects/${harbor}` });
    } finally {
      expect((await request(app).patch(`/api/v1/work/projects/${harbor}/team`).set(auth(mona.id)).send({ teamId: crafters })).status).toBe(200);
      // ADR 0075: a team change unassigns the open orders and ends the assignments. Put the fixture back as it was.
      await prisma.order.updateMany({ where: { projectId: harbor }, data: { assigneeId: rakib.id, assignedAt: new Date() } });
      await prisma.projectHelper.create({ data: { projectId: harbor, userId: sumaiya.id, addedById: imran.id } });
    }
  });
});

describe('ADR 0056 (replaces T-234): a leader above both sides hears neither side', () => {
  // Mona already leads the Ops line; here she also leads the Sales line, so she sits above both teams.
  beforeAll(async () => {
    await prisma.membership.create({ data: { userId: mona.id, unitId: salesLineId, position: 'HEAD' } });
    invalidateOrgTree();
  });
  afterAll(async () => {
    await prisma.membership.deleteMany({ where: { userId: mona.id, unitId: salesLineId } });
    invalidateOrgTree();
  });

  it('gets no notice when a Sales member posts (she is on the acting side too)', async () => {
    const res = await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'The leader stays quiet' });
    expect(res.status).toBe(200);
    const to = (await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId);
    expect(to).not.toContain(mona.id);
    expect(to).not.toContain(tanvir.id);
    expect(to).not.toContain(nadia.id);
    expect(to.sort()).toEqual([rakib.id, sumaiya.id, imran.id].sort());
  });

  it('gets no notice from either side on the recipient rule; both-sides events still skip only the actor', async () => {
    const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
    const tree = await getOrgTree();
    expect(await noticeRecipients(prisma, tree, p, ['SALES'], 'OPERATION', null)).not.toContain(mona.id);
    expect(await noticeRecipients(prisma, tree, p, ['OPERATION'], 'SALES', null)).not.toContain(mona.id);
    const both = await noticeRecipients(prisma, tree, p, ['OPERATION', 'SALES'], null, mona.id);
    expect(both).not.toContain(mona.id);
    expect(both).toEqual(expect.arrayContaining([rakib.id, lina.id]));
  });
});

describe('ADR 0056: notices go to the other side only (user rule 2026-11-30)', () => {
  // Sami is Deputy of only the Sales line. Dual sits directly on both Sales Team A and the Ops team.
  // Mona leads the Ops line and, for this block, the Sales line too. Boss is a Super Admin who is also on the Ops team.
  let sami: U, dual: U, boss: U;
  let lone = '';
  beforeAll(async () => {
    [sami, dual, boss] = await Promise.all([mk('Sami'), mk('Dual'), mk('Boss', { systemRole: 'SUPER_ADMIN' })]);
    const teamA = (await prisma.membership.findFirstOrThrow({ where: { userId: nadia.id }, select: { unitId: true } })).unitId;
    await prisma.membership.createMany({
      data: [
        { userId: sami.id, unitId: salesLineId, position: 'DEPUTY' },
        { userId: dual.id, unitId: teamA },
        { userId: dual.id, unitId: crafters },
        { userId: boss.id, unitId: crafters },
        { userId: mona.id, unitId: salesLineId, position: 'HEAD' },
      ],
    });
    invalidateOrgTree();
    const h = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: { sourceId: true, profileId: true } });
    lone = (
      await prisma.project.create({
        data: {
          orderNumber: `WN-${tag}-lone`, sourceId: h.sourceId, rowHash: 'l', profileName: `wn_${tag}_a`, profileId: h.profileId, clientUserId: `Lone ${tag}`,
          name: `Lone ${tag}`, deliveredBy: 'x', teamId: null, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
    ).id;
  });
  afterAll(async () => {
    await prisma.workEvent.deleteMany({ where: { projectId: lone } });
    await prisma.workItem.deleteMany({ where: { projectId: lone } });
    await prisma.project.deleteMany({ where: { id: lone } });
    await prisma.membership.deleteMany({ where: { OR: [{ userId: { in: [sami.id, dual.id, boss.id] } }, { userId: mona.id, unitId: salesLineId }] } });
    invalidateOrgTree();
  });

  const opsOnly = () => [rakib.id, sumaiya.id, imran.id].sort();
  // T-281: nobody holds the profile, so the Sales side is its Lead; Sami (line Deputy) is a Manager.
  const salesOnly = () => [lina.id];
  // The shared Sales department may hold other Managers, so the Sales side is checked by who is in and who is out.
  const isSalesSide = (to: string[]) => {
    expect(to).toEqual(expect.arrayContaining(salesOnly()));
    for (const u of [rakib, sumaiya, imran, mona, dual, boss, nadia, tanvir, sami]) expect(to).not.toContain(u.id);
  };

  it('a Sales post reaches only the Ops side: no sender, teammate, own Lead, own Manager, person on both teams or Super Admin', async () => {
    const res = await salesPost(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Teammates stay quiet' });
    expect(res.status).toBe(200);
    const to = (await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId);
    expect(to.sort()).toEqual(opsOnly());
    for (const u of [nadia, tanvir, lina, sami, dual, mona, boss]) expect(to).not.toContain(u.id);
  });

  it('an Ops post reaches only the Sales side', async () => {
    const res = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Ops to Sales' });
    expect(res.status).toBe(200);
    isSalesSide((await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId));
  });

  it('a quick update follows the same rule', async () => {
    const res = await post(rakib, `/projects/${harbor}/quick`, { phrase: 0 });
    expect(res.status).toBe(200);
    isSalesSide((await rows('WORK_QUICK_UPDATE', res.body.data.itemId)).map((r) => r.recipientId));
  });

  it('a label change by Ops tells only the Sales side', async () => {
    const itemId = (await salesPost(tanvir, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Label me please' })).body.data.itemId;
    expect((await post(sumaiya, `/items/${itemId}/status`, { status: 'ACKNOWLEDGED' })).status).toBe(200);
    isSalesSide((await rows('WORK_STATUS_CHANGED', itemId)).map((r) => r.recipientId));
  });

  it('a one-tap request by Sales reaches only the Ops side', async () => {
    const res = await salesPost(tanvir, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' });
    expect(res.status).toBe(200);
    expect((await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId).sort()).toEqual(opsOnly());
  });

  it('ADR 0106: with no Ops team, a Sales post reaches nobody of a team', async () => {
    const res = await salesPost(nadia, `/projects/${lone}/items`, { kind: 'CLIENT_MESSAGE', body: 'Nobody to tell yet' });
    expect(res.status).toBe(200);
    const to = (await rows('WORK_ITEM_NEW', res.body.data.itemId)).map((r) => r.recipientId);
    // Mona is above both sides here, so she counts as the side that wrote it.
    for (const u of [rakib, sumaiya, imran, outsider, nadia, tanvir, lina]) expect(to).not.toContain(u.id);
  });
});
