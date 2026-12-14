import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-289 / ADR 0060 §4: work item types by side, Daily log progress, Meeting, fixed type. Same team set-up as update-type.test.ts.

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
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { POST_RATE } from '../../src/modules/Work/work.actions';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';
import { sendProjectMeetingReminders } from '../../src/modules/Work/work.extras';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `IK-${tag}-${name}`, fullName: name, email: `ik-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let oldOrder = '';
let currentOrder = '';
let other = '';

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

const view = async (as: U, id = harbor, peek = true) => (await get(as, `/projects/${id}${peek ? '?peek=1' : ''}`)).body.data;
const itemOf = async (as: U, itemId: string) => (await view(as)).items.find((i: { id: string }) => i.id === itemId);

const holdShifts: string[] = [];
beforeAll(async () => {
  // These cases post many messages in a row; the 10-a-minute limit has its own test (whose-turn).
  POST_RATE.max = 1000;
  [rakib, sumaiya, imran, mona, nadia, tanvir, lina, outsider, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Sumaiya'), mk('Imran'), mk('Mona'), mk('Nadia'), mk('Tanvir'), mk('Lina'), mk('Outsider'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Operation Department 1', 'SERVICE_LINE', ops);
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
    ],
  });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `ik_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile)); // T-279: Sales members list only held profiles
  const sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ik ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  made.sources.push(sourceId);
  const project = (n: string, teamId: string, status: 'WIP' | 'MAINTENANCE') =>
    prisma.project
      .create({
        data: {
          orderNumber: `IK-${tag}-${n}`, sourceId, rowHash: n, profileName: `ik_${tag}_a`, profileId: profile, clientUserId: `Harbor Bites ${tag}`,
          deliveredBy: 'x', teamId, serviceLineId: opsLine, status, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  harbor = await project('harbor', crafters, 'WIP');
  other = await project('other', otherOps, 'MAINTENANCE');
  const order = (n: string) =>
    prisma.order.create({ data: { projectId: harbor, orderKey: `IK-${tag}-${n}`, orderNumber: `IK-${tag}-${n}`, kamStatus: 'WIP', progress: 10 }, select: { id: true } }).then((o) => o.id);
  oldOrder = await order('old');
  currentOrder = await order('current');
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: currentOrder, name: `Harbor Bites ${tag}` } });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `IK-${tag}-` } }, [rakib.id, sumaiya.id], true);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `IK-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: [harbor, other].filter(Boolean) } }, data: { currentOrderId: null } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `IK-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ik_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});


type Person = { id: string; fullName: string };
type Item = {
  id: string;
  kind: string;
  body: string;
  readyToShare: boolean;
  progress: number | null;
  meeting: { id: string; scheduledAt: string; link: string | null; cancelled: boolean; joinIds: string[]; people: Person[]; joins: string | null } | null;
};
const send = (as: U, body: object) => post(as, `/projects/${harbor}/items`, body);
const soon = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const msgOf = (res: request.Response) => res.body.message as string;

describe('T-289 · types by side', () => {
  it('accepts each type from its own side', async () => {
    const ok: [U, object][] = [
      [nadia, { kind: 'CLIENT_MESSAGE', body: 'Client says hello' }],
      [nadia, { kind: 'CLIENT_ISSUE', body: 'Client is unhappy with the logo' }],
      [nadia, { kind: 'CLIENT_WANTS_UPDATE' }],
      [nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(120) } }],
      [rakib, { kind: 'WORK_UPDATE', body: 'Homepage ready' }],
      // ADR 0068 §5: Operation sends no Draft or Delivery; a Meeting may come from either side (T-326).
      [rakib, { kind: 'MEETING', meeting: { scheduledAt: soon(150) } }],
      [rakib, { kind: 'ASK_FEEDBACK' }],
      [rakib, { kind: 'DAILY_LOG', body: 'Built the header', progress: 20 }],
    ];
    for (const [as, b] of ok) {
      const res = await send(as, b);
      expect(res.status, JSON.stringify(b)).toBe(200);
      const item = (res.body.data.items as Item[]).find((i) => i.id === res.body.data.itemId);
      expect(item?.kind).toBe((b as { kind: string }).kind);
    }
  });

  it('refuses each type from the other side', async () => {
    const bad: [U, object][] = [
      [rakib, { kind: 'CLIENT_MESSAGE', body: 'Client says hello' }],
      [rakib, { kind: 'CLIENT_ISSUE', body: 'Client is unhappy' }],
      [rakib, { kind: 'CLIENT_WANTS_UPDATE' }],
      // T-326 / ADR 0068 §5: a Meeting may be sent from either side, so it is not in this list any more.
      [nadia, { kind: 'WORK_UPDATE', body: 'Homepage draft', updateType: 'DRAFT' }],
      [nadia, { kind: 'ASK_FEEDBACK' }],
      [nadia, { kind: 'DAILY_LOG', body: 'Built the header', progress: 20 }],
    ];
    for (const [as, b] of bad) {
      const res = await send(as, b);
      expect(res.status, JSON.stringify(b)).toBe(403);
      expect(msgOf(res)).toMatch(/^Only (Sales|Operation) can send this$/);
    }
  });

  it('refuses system types from any user', async () => {
    for (const as of [nadia, rakib, admin]) {
      for (const kind of ['QUICK_UPDATE', 'ORDER_LINE', 'PORTAL_BOT']) expect((await send(as, { kind, body: 'hello there' })).status).toBe(400);
    }
  });

  it('refuses a Viewer with a friendly message', async () => {
    const res = await send(viewer, { kind: 'CLIENT_MESSAGE', body: 'Client says hello' });
    expect(res.status).toBe(403);
    expect(msgOf(res)).toBe('You have view-only access.');
  });
});

describe('T-289 · type is fixed after sending', () => {
  it('refuses a change that sends another type, and the type stays', async () => {
    const id = (await send(nadia, { kind: 'CLIENT_ISSUE', body: 'Wrong colours' })).body.data.itemId as string;
    const res = await post(rakib, `/items/${id}/status`, { status: 'ACKNOWLEDGED', kind: 'CLIENT_MESSAGE' });
    expect(res.status).toBe(400);
    expect(msgOf(res)).toBe('The type cannot change after sending');
    expect((await post(rakib, `/items/${id}/status`, { status: 'ACKNOWLEDGED', updateType: 'DRAFT' })).status).toBe(400);
    const row = await prisma.workItem.findUniqueOrThrow({ where: { id }, select: { kind: true, updateType: true, status: true } });
    expect(row).toMatchObject({ kind: 'CLIENT_ISSUE', updateType: 'UPDATE', status: 'NEW' });
  });
});

describe('T-289 · Daily log progress', () => {
  it('refuses missing, 55, 110, -10 and progress on another type', async () => {
    const cases: [object, string][] = [
      [{ kind: 'DAILY_LOG', body: 'Built the header' }, 'Pick the progress for this Daily log'],
      [{ kind: 'DAILY_LOG', body: 'Built the header', progress: 55 }, 'Pick a progress from 0 to 100%, in steps of 10'],
      [{ kind: 'DAILY_LOG', body: 'Built the header', progress: 110 }, 'Pick a progress from 0 to 100%, in steps of 10'],
      [{ kind: 'DAILY_LOG', body: 'Built the header', progress: -10 }, 'Pick a progress from 0 to 100%, in steps of 10'],
      [{ kind: 'WORK_UPDATE', body: 'Homepage ready', progress: 50 }, 'Only a Daily log has a progress'],
      [{ kind: 'DAILY_LOG', body: '', progress: 50 }, "Write a short note about today's work."],
    ];
    for (const [b, message] of cases) {
      const res = await send(rakib, b);
      expect(res.status, JSON.stringify(b)).toBe(400);
      expect(msgOf(res)).toBe(message);
    }
    expect((await send(nadia, { kind: 'CLIENT_MESSAGE', body: 'Client says hello', progress: 50 })).status).toBe(400);
  });

  it('copies progress and the log time to the item order only', async () => {
    const before = Date.now();
    const res = await send(rakib, { kind: 'DAILY_LOG', body: 'Finished the menu page', progress: 60 });
    expect(res.status).toBe(200);
    const item = (res.body.data.items as Item[]).find((i) => i.id === res.body.data.itemId);
    expect(item?.progress).toBe(60);
    const row = await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId }, select: { orderId: true, progress: true } });
    expect(row).toEqual({ orderId: currentOrder, progress: 60 });
    const cur = await prisma.order.findUniqueOrThrow({ where: { id: currentOrder }, select: { progress: true, lastLogAt: true } });
    expect(cur.progress).toBe(60);
    expect(cur.lastLogAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    const old = await prisma.order.findUniqueOrThrow({ where: { id: oldOrder }, select: { progress: true, lastLogAt: true } });
    expect(old).toEqual({ progress: 10, lastLogAt: null });
    // 0 and 100 are allowed.
    expect((await send(rakib, { kind: 'DAILY_LOG', body: 'All done here', progress: 100 })).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: currentOrder }, select: { progress: true } })).progress).toBe(100);
    expect((await send(rakib, { kind: 'DAILY_LOG', body: 'Starting again', progress: 0 })).status).toBe(200);
  });
});

describe('T-289 · Meeting', () => {
  it('refuses a meeting with no time, a past time, a bad link, or meeting fields on another type', async () => {
    expect(msgOf(await send(nadia, { kind: 'MEETING', body: 'Call soon' }))).toBe('Pick a date and time for the meeting.');
    expect(msgOf(await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: 'tomorrow' } }))).toBe('Pick a date and time for the meeting.');
    expect(msgOf(await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(-5) } }))).toBe('Pick a time in the future');
    expect((await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(60), link: 'javascript:alert(1)' } })).status).toBe(400);
    expect(msgOf(await send(nadia, { kind: 'CLIENT_MESSAGE', body: 'Client says hello', meeting: { scheduledAt: soon(60) } }))).toBe('Only a Meeting has a meeting time');
  });

  it('creates one meeting with the order, shows it in Meetings and on the item, and reminds both sides once', async () => {
    const at = soon(10);
    const res = await send(nadia, { kind: 'MEETING', body: 'Talk about the menu', meeting: { scheduledAt: at, link: 'https://meet.example.test/abc', joinIds: [rakib.id] } });
    expect(res.status).toBe(200);
    const itemId = res.body.data.itemId as string;
    const item = (res.body.data.items as Item[]).find((i) => i.id === itemId)!;
    expect(item.meeting).toMatchObject({ scheduledAt: new Date(at).toISOString(), link: 'https://meet.example.test/abc', people: [{ id: rakib.id, fullName: 'Rakib' }] });

    const meetings = await prisma.updateMeeting.findMany({ where: { id: item.meeting!.id }, select: { projectId: true, orderId: true, note: true, scheduledAt: true } });
    expect(meetings).toHaveLength(1);
    expect(meetings[0]).toMatchObject({ projectId: harbor, orderId: currentOrder, note: 'Talk about the menu' });

    const listed = (await get(nadia, '/meetings?when=upcoming')).body.data.items as { id: string }[];
    expect(listed.some((m) => m.id === item.meeting!.id)).toBe(true);
    const shown = ((await get(rakib, `/projects/${harbor}?peek=1`)).body.data.items as Item[]).find((i) => i.id === itemId);
    expect(shown?.meeting?.id).toBe(item.meeting!.id);

    await sendProjectMeetingReminders();
    const told = (
      await prisma.notification.findMany({ where: { type: 'MEETING_REMINDER', payload: { path: ['meetingId'], equals: item.meeting!.id } }, select: { recipientId: true } })
    ).map((n) => n.recipientId);
    for (const u of [rakib, imran, nadia, lina]) expect(told).toContain(u.id);
    await sendProjectMeetingReminders();
    expect(await prisma.notification.count({ where: { type: 'MEETING_REMINDER', payload: { path: ['meetingId'], equals: item.meeting!.id } } })).toBe(told.length);
  });
});

describe('T-308 · meeting link and who joins', () => {
  const meetingOf = (res: request.Response) => (res.body.data.items as Item[]).find((i) => i.id === res.body.data.itemId)!.meeting!;

  it('takes only an https:// link of at most 500 characters', async () => {
    const bad = ['http://meet.example.test/abc', 'ftp://meet.example.test', 'meet.example.test/abc', 'https://', `https://meet.example.test/${'a'.repeat(480)}`];
    for (const link of bad) {
      const res = await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(90), link } });
      expect(res.status, link).toBe(400);
      expect(msgOf(res)).toBe('Paste the full meeting link, starting with https://');
    }
    const res = await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(90), link: 'https://meet.example.test/xyz' } });
    expect(res.status).toBe(200);
    const row = await prisma.updateMeeting.findUniqueOrThrow({ where: { id: meetingOf(res).id }, select: { link: true, joinIds: true } });
    expect(row).toEqual({ link: 'https://meet.example.test/xyz', joinIds: [] });
  });

  it('drops attendees who cannot see the project and keeps the rest on the meeting row', async () => {
    const res = await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(120), joinIds: [rakib.id, lina.id, outsider.id, tanvir.id, randomUUID(), rakib.id] } });
    expect(res.status).toBe(200);
    const card = meetingOf(res);
    expect(card.joinIds).toEqual([rakib.id, lina.id]);
    expect(card.people.map((x) => x.fullName)).toEqual(['Rakib', 'Lina']);
    const item = await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId }, select: { meetingId: true } });
    expect(item.meetingId).toBe(card.id);
    const row = await prisma.updateMeeting.findUniqueOrThrow({ where: { id: card.id }, select: { joinIds: true } });
    expect(row.joinIds).toEqual([rakib.id, lina.id]);
  });

  it('lists the people who can see the project for the picker', async () => {
    const res = await get(nadia, `/projects/${harbor}/people`);
    expect(res.status).toBe(200);
    const ids = (res.body.data as (Person & { side: string })[]).map((x) => x.id);
    for (const u of [rakib, sumaiya, imran, nadia, lina]) expect(ids).toContain(u.id);
    for (const u of [outsider, tanvir]) expect(ids).not.toContain(u.id);
    expect((res.body.data as (Person & { side: string })[]).find((x) => x.id === rakib.id)?.side).toBe('OPERATION');
    expect((await get(outsider, `/projects/${harbor}/people`)).status).toBe(404);
  });

  it('shows a reschedule on the card, and the Meetings list carries link and who joins', async () => {
    const res = await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: soon(180), link: 'https://meet.example.test/move', joinIds: [rakib.id] } });
    const itemId = res.body.data.itemId as string;
    const card = meetingOf(res);
    const later = soon(300);
    expect((await request(app).patch(`/api/v1/work/meetings/${card.id}`).set(auth(lina.id)).send({ scheduledAt: later })).status).toBe(200);
    const shown = await itemOf(rakib, itemId);
    expect(shown.meeting).toMatchObject({ id: card.id, scheduledAt: new Date(later).toISOString(), link: 'https://meet.example.test/move', cancelled: false });

    const listed = ((await get(nadia, '/meetings?when=upcoming')).body.data.items as { id: string; scheduledAt: string; link: string | null; joins: Person[] }[]).find((m) => m.id === card.id);
    expect(listed).toMatchObject({ scheduledAt: new Date(later).toISOString(), link: 'https://meet.example.test/move', joins: [{ id: rakib.id, fullName: 'Rakib' }] });

    expect((await request(app).patch(`/api/v1/work/meetings/${card.id}`).set(auth(lina.id)).send({ cancel: true })).status).toBe(200);
    expect((await itemOf(rakib, itemId)).meeting.cancelled).toBe(true);
  });

  it('sends the Meeting notice with the wording time line', async () => {
    const res = await send(nadia, { kind: 'MEETING', meeting: { scheduledAt: '2999-12-03T16:00:00.000Z' } });
    expect(res.status).toBe(200);
    const n = await prisma.notification.findFirst({ where: { recipientId: rakib.id, type: 'WORK_ITEM_NEW', payload: { path: ['itemId'], equals: res.body.data.itemId } }, select: { payload: true } });
    expect((n?.payload as { text: string }).text).toBe(`Meeting on Harbor Bites ${tag} · 3 Dec, 10:00 PM`);
  });
});

describe('T-308 · Sales Message, Client title and Request info text', () => {
  it('lets Sales send a plain work update with the usual notice, and refuses Draft and Delivery from Sales', async () => {
    const res = await send(nadia, { kind: 'WORK_UPDATE', body: 'Client liked the menu', readyToShare: true });
    expect(res.status).toBe(200);
    expect(msgOf(res)).toBe('Sent to Operation');
    const item = (res.body.data.items as Item[]).find((i) => i.id === res.body.data.itemId)!;
    expect(item).toMatchObject({ kind: 'WORK_UPDATE', body: 'Client liked the menu', readyToShare: false });
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: item.id }, select: { fromSide: true, updateType: true } })).toEqual({ fromSide: 'SALES', updateType: 'UPDATE' });
    expect(await prisma.ticket.count({ where: { itemId: item.id } })).toBe(0);
    for (const updateType of ['DRAFT', 'DELIVERY']) {
      const bad = await send(nadia, { kind: 'WORK_UPDATE', body: 'Homepage draft', updateType });
      expect(bad.status).toBe(403);
      expect(msgOf(bad)).toBe('Only Operation can send this');
    }
    expect(msgOf(await send(rakib, { kind: 'WORK_UPDATE', body: 'Homepage ready' }))).toBe('Sent to Sales');
  });

  it('keeps the text of a Request info', async () => {
    const res = await send(rakib, { kind: 'ASK_FEEDBACK', body: 'Which logo did the client pick?' });
    expect(res.status).toBe(200);
    const item = (res.body.data.items as Item[]).find((i) => i.id === res.body.data.itemId)!;
    expect(item.body).toBe('Which logo did the client pick?');
    expect((await send(rakib, { kind: 'ASK_FEEDBACK' })).status).toBe(200);
    // Client wants update still keeps no text.
    const cwu = await send(nadia, { kind: 'CLIENT_WANTS_UPDATE', body: 'ignored text' });
    expect((cwu.body.data.items as Item[]).find((i) => i.id === cwu.body.data.itemId)!.body).toBe('');
  });

  it('uses the wording lines for Client issue and Daily log notices', async () => {
    const issue = await send(nadia, { kind: 'CLIENT_ISSUE', body: 'Client is unhappy with the colours' });
    const textOf = async (to: U, itemId: string) =>
      ((await prisma.notification.findFirst({ where: { recipientId: to.id, type: 'WORK_ITEM_NEW', payload: { path: ['itemId'], equals: itemId } }, select: { payload: true } }))?.payload as { text: string }).text;
    expect(await textOf(imran, issue.body.data.itemId)).toBe(`Client issue on Harbor Bites ${tag}: Client is unhappy with the colours`);
    const log = await send(rakib, { kind: 'DAILY_LOG', body: 'Built the footer', progress: 60 });
    expect(await textOf(lina, log.body.data.itemId)).toBe(`Daily log on Harbor Bites ${tag} · 60%`);
  });
});
