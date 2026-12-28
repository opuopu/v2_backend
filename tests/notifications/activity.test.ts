import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0043 (T-207 to T-209): Activity list and filters, unseen Meetings / Issues counts, mute per project, push devices.

const pushed = vi.hoisted(() => ({ calls: [] as { userIds: string[]; title: string; url: string }[], live: [] as { ids: string[]; event: Record<string, unknown> }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (ids: string[], event: Record<string, unknown>) => {
    pushed.live.push({ ids, event });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
// ADR 0051: the fan-out job runs inline here, so a post's live event and push are still visible to the tests.
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (name: string, data: unknown) => {
    if (name !== 'realtimeFanout') return;
    const { runFanout } = await import('../../src/modules/Notification/notification.fanout');
    await runFanout(data as Parameters<typeof runFanout>[0]);
  },
}));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async (userIds: string[], notice: { title: string; url: string }) => {
    pushed.calls.push({ userIds, title: notice.title, url: notice.url });
  },
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
/** An issue is raised with at least one file (ADR 0103). */
const shotBy = (u: { id: string }) => ({ key: `ISSUE_ATTACHMENT/${u.id}/${randomUUID()}-shot.png`, name: 'shot.png', contentType: 'image/png', size: 100 });
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `NA-${tag}-${name}`, fullName: name, email: `na-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const api = (as: U) => ({
  get: (url: string) => request(app).get(`/api/v1${url}`).set(auth(as.id)),
  post: (url: string, body: object = {}) => request(app).post(`/api/v1${url}`).set(auth(as.id)).send(body),
  put: (url: string, body: object = {}) => request(app).put(`/api/v1${url}`).set(auth(as.id)).send(body),
  patch: (url: string, body: object) => request(app).patch(`/api/v1${url}`).set(auth(as.id)).send(body),
  del: (url: string, body?: object) => request(app).delete(`/api/v1${url}`).set(auth(as.id)).send(body ?? {}),
});
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

let rakib: U, imran: U, nadia: U, lina: U, outsider: U, blocked: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let hidden = '';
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
  [rakib, imran, nadia, lina, outsider] = await Promise.all(['Rakib', 'Imran', 'Nadia', 'Lina', 'Outsider'].map((n) => mk(n)));
  blocked = await mk('Blocked', { accountStatus: 'BLOCKED' });
  const opsLine = await unit('NA ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('NA crafters', 'TEAM', opsLine);
  const otherOps = await unit('NA other ops', 'TEAM', opsLine);
  const salesLine = await unit('NA sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('NA sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: blocked.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
    ],
  });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `na_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `na ${tag}`, createdById: imran.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  const project = (n: string, teamId: string) =>
    prisma.project
      .create({
        data: {
          orderNumber: `NA-${tag}-${n}`, sourceId, rowHash: n, profileName: `na_${tag}_a`, profileId: profile, clientUserId: `${n} ${tag}`,
          name: `${n} ${tag}`, deliveredBy: 'x', teamId, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  harbor = await project('Harbor', crafters);
  hidden = await project('Hidden', otherOps);
  // T-294: a plain Operation member sees a project only as an order's assignee or helper; with no assignee the
  // Operation side is the Lead only, so rakib is made the assignee.
  await linkOpsMembers(prisma, { id: harbor }, [rakib.id], true);
  // T-334 / ADR 0071 §6: a Sales member reaches only the projects of the profiles they hold now; Nadia holds this one.
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `NA-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projects = [harbor, hidden].filter(Boolean);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.pushSubscription.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.projectMute.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: userIds.map((id) => `notify.leadSoundAll.${id}`) } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.issueActivity.deleteMany({ where: { issue: { projectId: { in: projects } } } });
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `NA-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `na_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(() => {
  pushed.calls = [];
  pushed.live = [];
});

describe('Activity list (T-207)', () => {
  const seed = async (who: U, type: string, projectId: string | null, read = false) =>
    prisma.notification.create({ data: { recipientId: who.id, type, payload: projectId ? { projectId, text: type } : { text: type }, readAt: read ? new Date() : null }, select: { id: true } });

  it('lists only my rows, newest first, and each filter keeps only its types', async () => {
    await seed(lina, 'WORK_ITEM_NEW', harbor);
    await seed(lina, 'WORK_QUICK_UPDATE', harbor, true);
    await seed(lina, 'MEETING_SCHEDULED', harbor);
    await seed(lina, 'ISSUE_RAISED', harbor, true);
    await seed(lina, 'CHAT_MENTION', null);
    await seed(nadia, 'MEETING_SCHEDULED', harbor);

    const all = (await api(lina).get('/notifications?limit=30')).body;
    expect(all.data.map((r: { type: string }) => r.type)).toEqual(['CHAT_MENTION', 'ISSUE_RAISED', 'MEETING_SCHEDULED', 'WORK_QUICK_UPDATE', 'WORK_ITEM_NEW']);
    expect(all.meta).toMatchObject({ limit: 30, nextCursor: null });
    expect((await api(lina).get('/notifications/unread-count')).body.data).toEqual({ count: 3 });
    const types = async (filter: string) => (await api(lina).get(`/notifications?filter=${filter}`)).body.data.map((r: { type: string }) => r.type);
    expect(await types('updates')).toEqual(['WORK_QUICK_UPDATE', 'WORK_ITEM_NEW']);
    expect(await types('meetings')).toEqual(['MEETING_SCHEDULED']);
    expect(await types('issues')).toEqual(['ISSUE_RAISED']);
    expect(await types('unread')).toEqual(['CHAT_MENTION', 'MEETING_SCHEDULED', 'WORK_ITEM_NEW']);
    expect((await api(lina).get('/notifications?filter=nope')).status).toBe(400);
  });

  it('pages by cursor and marks all read without touching anyone else', async () => {
    const page1 = (await api(lina).get('/notifications?limit=2')).body;
    expect(page1.data).toHaveLength(2);
    const page2 = (await api(lina).get(`/notifications?limit=2&cursor=${page1.meta.nextCursor}`)).body;
    expect(page2.data[0].id).not.toBe(page1.data[1].id);
    expect((await api(lina).post('/notifications/read-all')).status).toBe(200);
    expect((await api(lina).get('/notifications?filter=unread')).body.data).toHaveLength(0);
    expect((await api(nadia).get('/notifications?filter=unread')).body.data.length).toBeGreaterThan(0);
  });
});

describe('unseen Meetings and Issues counts (T-207)', () => {
  const counts = async (as: U) => (await api(as).get('/work/counts')).body.data as { meetings: number; issues: number };

  it('a meeting counts until Meetings is opened; the person\'s own meeting never counts', async () => {
    expect((await api(rakib).post('/notifications/seen', { area: 'meetings' })).status).toBe(200);
    expect((await api(nadia).post('/notifications/seen', { area: 'meetings' })).status).toBe(200);
    expect((await counts(rakib)).meetings).toBe(0);
    expect((await api(nadia).post(`/work/projects/${harbor}/meetings`, { scheduledAt: inMinutes(120) })).status).toBe(200);
    expect((await counts(rakib)).meetings).toBe(1);
    expect((await counts(nadia)).meetings).toBe(0);
    await api(rakib).post('/notifications/seen', { area: 'meetings' });
    expect((await counts(rakib)).meetings).toBe(0);
    expect((await api(rakib).post('/notifications/seen', { area: 'nope' })).status).toBe(400);
  });

  it('ADR 0102 §19: today\'s meetings still to come stay counted after Meetings was opened', async () => {
    const today = async (as: U) => (await api(as).get('/work/counts')).body.data.meetingsToday as number;
    const before = await today(rakib);
    const { id } = await prisma.updateMeeting.create({ data: { projectId: harbor, scheduledAt: new Date(Date.now() + 20_000), createdById: nadia.id }, select: { id: true } });
    const over = await prisma.updateMeeting.create({ data: { projectId: harbor, scheduledAt: new Date(Date.now() - 60_000), createdById: nadia.id }, select: { id: true } });
    const tomorrow = await prisma.updateMeeting.create({ data: { projectId: harbor, scheduledAt: new Date(Date.now() + 86_400_000), createdById: nadia.id }, select: { id: true } });
    await api(rakib).post('/notifications/seen', { area: 'meetings' });
    expect(await today(rakib)).toBe(before + 1);
    await prisma.updateMeeting.deleteMany({ where: { id: { in: [id, over.id, tomorrow.id] } } });
  });

  it('an issue counts when raised or changed by someone else since Issues was last opened', async () => {
    await api(rakib).post('/notifications/seen', { area: 'issues' });
    await api(imran).post('/notifications/seen', { area: 'issues' });
    expect((await counts(rakib)).issues).toBe(0);
    const issueId = (await api(nadia).post(`/work/projects/${harbor}/issues`, { reason: 'DEADLINE_AT_RISK', attachments: [shotBy(nadia)] })).body.data.issueId;
    expect((await counts(rakib)).issues).toBe(1);
    await api(rakib).post('/notifications/seen', { area: 'issues' });
    await api(imran).post('/notifications/seen', { area: 'issues' });
    expect((await counts(rakib)).issues).toBe(0);
    expect((await api(imran).post(`/issues/${issueId}/status`, { status: 'WIP', note: 'On it', version: 0 })).status).toBe(200);
    expect((await counts(rakib)).issues).toBe(1);
    expect((await counts(imran)).issues).toBe(0);
    expect((await counts(outsider)).issues).toBe(0);
  });
});

describe('mute per project (T-208)', () => {
  it('a person mutes and unmutes a project they see; a project they cannot see is 404', async () => {
    expect((await api(rakib).put(`/notifications/mutes/${harbor}`)).body.data).toEqual({ projectId: harbor, muted: true });
    expect((await api(rakib).put(`/notifications/mutes/${harbor}`)).status).toBe(200);
    expect((await api(rakib).get('/notifications/mutes')).body.data).toEqual({ projectIds: [harbor] });
    expect((await api(imran).get('/notifications/mutes')).body.data).toEqual({ projectIds: [] });
    expect((await api(rakib).put(`/notifications/mutes/${hidden}`)).status).toBe(404);
    expect((await api(rakib).put('/notifications/mutes/not-a-uuid')).status).toBe(404);
    expect((await api(rakib).del(`/notifications/mutes/${harbor}`)).body.data).toEqual({ projectId: harbor, muted: false });
    expect((await api(rakib).get('/notifications/mutes')).body.data).toEqual({ projectIds: [] });
  });

  it('muted: the row and the live event still arrive (one shared event, the client applies mute), Activity shows it, but no push', async () => {
    await api(rakib).put(`/notifications/mutes/${harbor}`);
    // T-281: a team Head is silent by default (no push); Imran turns "Play sound for every notification" on so he is pushed.
    await api(imran).patch('/users/me/notification-settings', { leadSoundAll: true });
    try {
      const res = await api(nadia).post(`/work/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Muted test' });
      expect(res.status).toBe(200);
      const itemId = res.body.data.itemId;
      const rows = await prisma.notification.findMany({ where: { type: 'WORK_ITEM_NEW', payload: { path: ['itemId'], equals: itemId } }, select: { recipientId: true } });
      expect(rows.map((r) => r.recipientId).sort()).toEqual([rakib.id, imran.id].sort());
      // ADR 0051: one broadcast to both; per-person mute is not in the shared payload.
      const live = pushed.live.filter((l) => l.event.type === 'notification' && l.event.itemId === itemId);
      expect(live).toHaveLength(1);
      expect([...live[0].ids].sort()).toEqual([rakib.id, imran.id].sort());
      expect(live[0].event).not.toHaveProperty('muted');
      expect(pushed.calls).toHaveLength(1);
      expect(pushed.calls[0].userIds).toContain(imran.id);
      expect(pushed.calls[0].userIds).not.toContain(rakib.id);
      expect(pushed.calls[0].userIds).not.toContain(blocked.id);
      const top = (await api(rakib).get('/notifications?filter=updates')).body.data[0];
      expect(top).toMatchObject({ type: 'WORK_ITEM_NEW', muted: true });
      expect((await api(imran).get('/notifications?filter=updates')).body.data[0]).toMatchObject({ muted: false });
    } finally {
      await api(rakib).del(`/notifications/mutes/${harbor}`);
      await api(imran).patch('/users/me/notification-settings', { leadSoundAll: false });
    }
  });
});

describe('notification loading (T-216, ADR 0047)', () => {
  it('a person with 5,000 notifications gets the right unread count from the count route; pages stay small', async () => {
    const heavy = await mk('Heavy');
    const base = Date.now() - 3_600_000;
    await prisma.notification.createMany({
      data: Array.from({ length: 5000 }, (_, i) => ({ recipientId: heavy.id, type: 'WORK_ITEM_NEW', payload: { n: i }, createdAt: new Date(base + i), readAt: i < 40 ? new Date() : null })),
    });
    expect((await api(heavy).get('/notifications/unread-count')).body.data).toEqual({ count: 4960 });
    const page = (await api(heavy).get('/notifications?limit=20')).body;
    expect(page.data).toHaveLength(20);
    expect(typeof page.meta.nextCursor).toBe('string');

    // Mark all read: one request, one updateMany on the server, whatever the size.
    const res = await api(heavy).post('/notifications/read-all');
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(4960);
    expect((await api(heavy).get('/notifications/unread-count')).body.data).toEqual({ count: 0 });
  });

  it('cursor paging gives no duplicates or gaps when new rows arrive between pages (ties on createdAt included)', async () => {
    const pager = await mk('Pager');
    const t0 = Date.now() - 600_000;
    // 45 rows; every three share one createdAt, so the id breaks the tie.
    await prisma.notification.createMany({
      data: Array.from({ length: 45 }, (_, i) => ({ recipientId: pager.id, type: 'MEETING_SCHEDULED', payload: { n: i }, createdAt: new Date(t0 + Math.floor(i / 3) * 1000) })),
    });
    const original = (await prisma.notification.findMany({ where: { recipientId: pager.id }, select: { id: true } })).map((r) => r.id.toString());
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const body: { data: { id: string }[]; meta: { nextCursor: string | null } } = (await api(pager).get(`/notifications?limit=20${cursor ? `&cursor=${cursor}` : ''}`)).body;
      seen.push(...body.data.map((r) => r.id));
      cursor = body.meta.nextCursor;
      pages += 1;
      // New notifications land while the person scrolls.
      if (pages === 1) {
        await prisma.notification.createMany({ data: Array.from({ length: 5 }, (_, i) => ({ recipientId: pager.id, type: 'ISSUE_RAISED', payload: { late: i } })) });
      }
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...original].sort());
    // Filters are applied on the server with the same cursor.
    const meetings = (await api(pager).get('/notifications?limit=20&filter=meetings')).body;
    expect(meetings.data).toHaveLength(20);
    expect(meetings.data.every((r: { type: string }) => r.type === 'MEETING_SCHEDULED')).toBe(true);
  });

  it('the retention job deletes only notifications older than 90 days', async () => {
    const { deleteOldNotifications } = await import('../../src/modules/Notification/notification.service');
    const old = await mk('Old');
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;
    await prisma.notification.createMany({
      data: [
        { recipientId: old.id, type: 'WORK_ITEM_NEW', payload: { age: 91 }, createdAt: new Date(now.getTime() - 91 * day) },
        { recipientId: old.id, type: 'WORK_ITEM_NEW', payload: { age: 200 }, createdAt: new Date(now.getTime() - 200 * day) },
        { recipientId: old.id, type: 'WORK_ITEM_NEW', payload: { age: 89 }, createdAt: new Date(now.getTime() - 89 * day) },
        { recipientId: old.id, type: 'WORK_ITEM_NEW', payload: { age: 0 }, createdAt: now },
      ],
    });
    expect(await deleteOldNotifications(now, 1, { recipientIds: [old.id] })).toBe(2);
    const left = await prisma.notification.findMany({ where: { recipientId: old.id }, select: { payload: true } });
    expect(left.map((r) => (r.payload as { age: number }).age).sort((a, b) => a - b)).toEqual([0, 89]);
  });
});

describe('system notices (T-218)', () => {
  it('reach only active Super Admins, stay out of Activity, the bell count and live events, and show on the System log', async () => {
    const { notifyNow } = await import('../../src/modules/Notification/notification.service');
    const admin = await mk('SysAdmin', { systemRole: 'SUPER_ADMIN' });
    const blockedAdmin = await mk('SysBlocked', { systemRole: 'SUPER_ADMIN', accountStatus: 'BLOCKED' });
    pushed.live = [];
    await notifyNow([admin.id, blockedAdmin.id, rakib.id, nadia.id], 'JOB_FAILED', { jobName: 'cleanup', failures: 3 });
    await notifyNow([admin.id, rakib.id], 'SYNC_ERROR', { message: 'Sheet unreadable' });
    await notifyNow([admin.id], 'CHAT_MENTION', { senderName: 'Nadia', preview: 'hi' });

    const rows = await prisma.notification.findMany({ where: { type: { in: ['JOB_FAILED', 'SYNC_ERROR'] }, recipientId: { in: [admin.id, blockedAdmin.id, rakib.id, nadia.id] } }, select: { recipientId: true } });
    expect(rows.map((r) => r.recipientId)).toEqual([admin.id, admin.id]);
    expect(pushed.live.filter((l) => (l.event.notification as { type?: string } | undefined)?.type?.match(/JOB_FAILED|SYNC_ERROR/))).toHaveLength(0);

    const activity = (await api(admin).get('/notifications?limit=20')).body.data.map((r: { type: string }) => r.type);
    expect(activity).toEqual(['CHAT_MENTION']);
    expect((await api(admin).get('/notifications?limit=20&filter=unread')).body.data.map((r: { type: string }) => r.type)).toEqual(['CHAT_MENTION']);
    expect((await api(admin).get('/notifications/unread-count')).body.data).toEqual({ count: 1 });
    const log = (await api(admin).get('/notifications/system')).body.data.map((r: { type: string }) => r.type);
    expect(log.sort()).toEqual(['JOB_FAILED', 'SYNC_ERROR']);
    expect((await api(rakib).get('/notifications/system')).status).toBe(403);
  });
});
