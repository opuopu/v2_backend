import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-160 / ADR 0033: issues and meetings raised from the project, and the meeting reminder.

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
import { linkOpsMembers } from '../helpers/opsLink';
import { sendProjectMeetingReminders } from '../../src/modules/Work/work.extras';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
/** An issue is raised with at least one file (ADR 0103). */
const shotBy = (u: { id: string }) => ({ key: `ISSUE_ATTACHMENT/${u.id}/${randomUUID()}-shot.png`, name: 'shot.png', contentType: 'image/png', size: 100 });
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WX-${tag}-${name}`, fullName: name, email: `wx-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);
const patch = (as: U, path: string, body: object = {}) => request(app).patch(`/api/v1/work${path}`).set(auth(as.id)).send(body);
const issueStatus = (as: U, id: string, status: string, note: string, version: number) =>
  request(app)
    .post(`/api/v1/issues/${id}/status`)
    .set(auth(as.id))
    // ADR 0080: Resolved needs a screenshot as proof.
    .send({ status, note, version, ...(status === 'RESOLVED' ? { attachments: [{ key: `ISSUE_ATTACHMENT/${as.id}/${randomUUID()}-proof.png`, name: 'proof.png', contentType: 'image/png', size: 10 }] } : {}) });
const notes = (type: string, key: string, value: string) =>
  prisma.notification.findMany({ where: { type, payload: { path: [key], equals: value } }, select: { recipientId: true } });
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, admin: U, viewer: U, salesMgr: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let other = '';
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

const view = async (as: U, id = harbor, peek = true) => (await get(as, `/projects/${id}${peek ? '?peek=1' : ''}`)).body.data;

beforeAll(async () => {
  [rakib, sumaiya, imran, mona, nadia, tanvir, lina, outsider, admin, viewer, salesMgr] = await Promise.all([
    mk('Rakib'), mk('Sumaiya'), mk('Imran'), mk('Mona'), mk('Nadia'), mk('Tanvir'), mk('Lina'), mk('Outsider'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }), mk('SalesMgr'),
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
      { userId: salesMgr.id, unitId: sales, position: 'MANAGER' },
    ],
  });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `wx_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  const sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wx ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  made.sources.push(sourceId);
  const project = (n: string, teamId: string, status: 'WIP' | 'MAINTENANCE') =>
    prisma.project
      .create({
        data: {
          orderNumber: `WX-${tag}-${n}`, sourceId, rowHash: n, profileName: `wx_${tag}_a`, profileId: profile, clientUserId: `Harbor Bites ${tag}`,
          deliveredBy: 'x', teamId, serviceLineId: opsLine, status, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  harbor = await project('harbor', crafters, 'WIP');
  other = await project('other', otherOps, 'MAINTENANCE');
  // T-281: on the Sales side the holder and the Head hear work notices; Tanvir holds the profile, Nadia does not.
  holdShifts.push(await holdProfile(prisma, tanvir.id, profile));
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WX-${tag}-` } }, [rakib.id, sumaiya.id], true);
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WX-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.issueActivity.deleteMany({ where: { issue: { projectId: { in: [harbor, other].filter(Boolean) } } } });
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WX-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wx_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});


describe('raise issue', () => {
  it('only Sales (and the Super Admin, ADR 0121) raises, and Custom needs remarks', async () => {
    expect((await post(rakib, `/projects/${harbor}/issues`, { reason: 'CLIENT_MAY_CANCEL', attachments: [shotBy(rakib)] })).status).toBe(403);
    // ADR 0121: the Super Admin passes the Sales check; the missing remarks stop it before anything is saved.
    expect((await post(admin, `/projects/${harbor}/issues`, { reason: 'CUSTOM', attachments: [shotBy(admin)] })).status).toBe(400);
    expect((await post(lina, `/projects/${harbor}/issues`, { reason: 'CUSTOM', attachments: [shotBy(lina)] })).status).toBe(400);
  });

  it('creates the issue, a history note, the header chip and tells everyone on both sides', async () => {
    const res = await post(lina, `/projects/${harbor}/issues`, { reason: 'CLIENT_MAY_CANCEL', remarks: 'Threatened to cancel', attachments: [shotBy(lina)] });
    expect(res.status).toBe(200);
    const issueId = res.body.data.issueId;
    expect(res.body.data.project.issueOpen).toBe(true);
    const note = res.body.data.project.events.find((e: { type: string }) => e.type === 'ISSUE_RAISED');
    expect(note).toMatchObject({ actor: { fullName: 'Lina', side: 'SALES' }, meta: { reason: 'CLIENT_MAY_CANCEL', issueId } });
    // T-281: Ops team members and Lead, the Sales holder; ADR 0077: the Manager too. Never the actor, a member without the profile or another team.
    const told = (await notes('ISSUE_RAISED', 'issueId', issueId)).map((n) => n.recipientId);
    for (const u of [imran, tanvir, rakib, sumaiya, mona]) expect(told).toContain(u.id);
    for (const u of [lina, nadia, outsider]) expect(told).not.toContain(u.id);
    const row = await prisma.issueEntry.findUniqueOrThrow({ where: { id: issueId } });
    expect(row).toMatchObject({ reason: 'CLIENT_MAY_CANCEL', summary: 'Threatened to cancel', projectId: harbor });
    // It is not an item: nothing new in the Open queue.
    expect((await get(rakib, '/queue')).body.data).toHaveLength(0);
  });

  it("the Operation Manager raises one too, as Sales does; a team Lead still may not", async () => {
    expect((await post(imran, `/projects/${harbor}/issues`, { reason: 'CLIENT_MAY_CANCEL', attachments: [shotBy(imran)] })).status).toBe(403);
    const res = await post(mona, `/projects/${harbor}/issues`, { reason: 'CLIENT_UNHAPPY', remarks: 'Client upset about the delay', attachments: [shotBy(mona)] });
    expect(res.status).toBe(200);
    const issueId = res.body.data.issueId;
    // The same flow: the Operation team and its Lead, and the Sales holder, are told.
    const told = (await notes('ISSUE_RAISED', 'issueId', issueId)).map((n) => n.recipientId);
    for (const u of [imran, rakib, lina]) expect(told).toContain(u.id);
    expect(told).not.toContain(mona.id);
    await prisma.issueEntry.update({ where: { id: issueId }, data: { status: 'CANCELLED' } }).catch(() => undefined);
  });
});

describe('issue status', () => {
  let id = '';
  it('an Operation member is refused, a leader with a note changes it and the history notes it', async () => {
    id = (await post(lina, `/projects/${harbor}/issues`, { reason: 'DEADLINE_AT_RISK', attachments: [shotBy(lina)] })).body.data.issueId;
    // Rakib has the order, so he could start work (ADR 0102 §16); Sumaiya does not, and neither may resolve it.
    expect((await issueStatus(rakib, id, 'RESOLVED', 'looking', 0)).status).toBe(403);
    expect((await issueStatus(sumaiya, id, 'WIP', 'looking', 0)).status).toBe(403);
    expect((await issueStatus(imran, id, 'WIP', '', 0)).status).toBe(400);
    expect((await issueStatus(imran, id, 'WIP', 'On it', 0)).status).toBe(200);
    const ev = (await view(lina)).events.filter((e: { type: string }) => e.type === 'ISSUE_STATUS').at(-1);
    expect(ev).toMatchObject({ meta: { issueId: id, from: 'OPEN', to: 'WIP', note: 'On it' } });
  });

  it('the Sales leader may not resolve it, the Operation Lead may, and the page shows who resolved it', async () => {
    expect((await issueStatus(lina, id, 'RESOLVED', 'Client calm', 1)).status).toBe(403);
    expect((await issueStatus(imran, id, 'RESOLVED', 'Client calm', 1)).status).toBe(200);
    const list = (await get(lina, '/issues?filter=resolved')).body.data;
    const row = list.items.find((i: { id: string }) => i.id === id);
    expect(row).toMatchObject({ status: 'RESOLVED', resolvedBy: { fullName: 'Imran' }, resolvedNote: 'Client calm', reasonLabel: 'Deadline at risk' });
  });

  it('a Sales member who raised it may only cancel it while it is Open (ADR 0102 §16)', async () => {
    const other2 = (await post(tanvir, `/projects/${harbor}/issues`, { reason: 'LONG_NO_UPDATE', attachments: [shotBy(tanvir)] })).body.data.issueId;
    expect((await issueStatus(tanvir, other2, 'WIP', 'x', 0)).status).toBe(403);
    expect((await issueStatus(tanvir, other2, 'RESOLVED', 'x', 0)).status).toBe(403);
    expect((await issueStatus(tanvir, other2, 'CANCELLED', 'raised by mistake', 0)).status).toBe(200);
  });

  it('the Issues page lists open issues first with counts and hides other teams', async () => {
    const page = (await get(rakib, '/issues?filter=all')).body.data;
    expect(page.counts.open).toBeGreaterThan(0);
    const closed = (s: string) => !['OPEN', 'WIP', 'DISPUTE'].includes(s);
    const statuses: string[] = page.items.map((i: { status: string }) => i.status);
    const firstClosed = statuses.findIndex(closed);
    if (firstClosed >= 0) expect(statuses.slice(firstClosed).every(closed)).toBe(true);
    expect((await get(outsider, '/issues?filter=all')).body.data.items).toHaveLength(0);
    expect((await get(imran, '/issues?filter=open')).body.data.items[0].canChangeStatus).toBe(true);
    expect((await get(sumaiya, '/issues?filter=open')).body.data.items[0].canChangeStatus).toBe(false);
  });

  it('the Issues page can be limited to one project', async () => {
    const mine = (await get(lina, `/issues?filter=all&projectId=${harbor}`)).body.data;
    expect(mine.items.length).toBeGreaterThan(0);
    expect(mine.items.every((i: { project: { id: string } }) => i.project.id === harbor)).toBe(true);
    expect((await get(lina, `/issues?filter=all&projectId=${randomUUID()}`)).body.data.items).toHaveLength(0);
  });
});

describe('issue files and proof (ADR 0080)', () => {
  const file = (as: U, name: string, contentType = 'image/png') => ({ key: `ISSUE_ATTACHMENT/${as.id}/${randomUUID()}-${name}`, name, contentType, size: 1200 });
  const dl = (as: U, key: string) => request(app).get(`/api/v1/files/download-url?key=${encodeURIComponent(key)}`).set(auth(as.id));
  let id = '';
  let shot: ReturnType<typeof file>;

  it('Sales raises with an image and a PDF; both sides see and open them, an outsider cannot', async () => {
    // Nothing is raised without a file.
    const bare = await post(lina, `/projects/${harbor}/issues`, { reason: 'CLIENT_UNHAPPY' });
    expect([bare.status, bare.body.message]).toEqual([400, 'Add a screenshot or a PDF of the issue']);
    shot = file(lina, 'shot.png');
    const doc = file(lina, 'brief.pdf', 'application/pdf');
    const res = await post(lina, `/projects/${harbor}/issues`, { reason: 'CLIENT_UNHAPPY', remarks: 'Logo wrong', attachments: [shot, doc] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    id = res.body.data.issueId;
    const row = (await get(imran, '/issues')).body.data.items.find((i: { id: string }) => i.id === id);
    expect(row.files).toEqual([
      { key: shot.key, name: 'shot.png', contentType: 'image/png', size: 1200, proof: false },
      { key: doc.key, name: 'brief.pdf', contentType: 'application/pdf', size: 1200, proof: false },
    ]);
    expect((await dl(imran, shot.key)).status).toBe(200);
    expect((await dl(lina, doc.key)).status).toBe(200);
    expect((await dl(outsider, shot.key)).status).toBe(403);
  });

  it("refuses a file that is not the caller's own issue upload", async () => {
    const res = await post(lina, `/projects/${harbor}/issues`, { reason: 'CLIENT_UNHAPPY', remarks: 'x', attachments: [file(imran, 'not-mine.png')] });
    expect(res.status).toBe(400);
    const wrongPurpose = { ...file(lina, 'a.png'), key: `WORK_ATTACHMENT/${lina.id}/${randomUUID()}-a.png` };
    expect((await post(lina, `/projects/${harbor}/issues`, { reason: 'CLIENT_UNHAPPY', remarks: 'x', attachments: [wrongPurpose] })).status).toBe(400);
  });

  it('ADR 0084: Resolved needs a note and a proof file (image or PDF); the proof is marked', async () => {
    const send = (attachments: object[], note = 'Fixed and sent') =>
      request(app).post(`/api/v1/issues/${id}/status`).set(auth(imran.id)).send({ status: 'RESOLVED', note, version: 0, attachments });
    expect((await send([])).body.message).toBe('Add a screenshot or a file as proof to resolve this issue');
    expect((await send([file(imran, 'proof.png')], '')).status).toBe(400);
    expect((await send([file(lina, 'proof.png')])).status).toBe(400);
    const proof = file(imran, 'proof.png');
    expect((await send([proof])).status).toBe(200);
    const row = (await get(lina, '/issues?filter=resolved')).body.data.items.find((i: { id: string }) => i.id === id);
    expect(row.files.find((f: { key: string }) => f.key === proof.key)).toMatchObject({ proof: true });
    expect(row.files.find((f: { key: string }) => f.key === shot.key)).toMatchObject({ proof: false });
    expect((await dl(lina, proof.key)).status).toBe(200);
  });
});

describe('meetings', () => {
  let meetingId = '';
  it('only Sales schedules; both sides are told and the history notes it', async () => {
    expect((await post(rakib, `/projects/${harbor}/meetings`, { scheduledAt: inMinutes(120) })).status).toBe(403);
    expect((await post(lina, `/projects/${harbor}/meetings`, { scheduledAt: inMinutes(-5) })).status).toBe(400);
    const res = await post(lina, `/projects/${harbor}/meetings`, { scheduledAt: inMinutes(120), note: 'https://meet.example/abc' });
    expect(res.status).toBe(200);
    meetingId = res.body.data.meetingId;
    expect(res.body.data.project.nextMeeting).toMatchObject({ id: meetingId });
    expect(res.body.data.project.events.at(-1)).toMatchObject({ type: 'MEETING_SCHEDULED', meta: { meetingId } });
    // ADR 0037 / T-281: both sides hear it (Sales: the holder); ADR 0077: the Manager too. Not the scheduler or another team.
    const told = (await notes('MEETING_SCHEDULED', 'meetingId', meetingId)).map((n) => n.recipientId);
    for (const u of [rakib, sumaiya, imran, tanvir, mona]) expect(told).toContain(u.id);
    for (const u of [lina, nadia, outsider]) expect(told).not.toContain(u.id);
  });

  it('lists it as upcoming for both teams, with Reschedule for both (ADR 0077)', async () => {
    const ops = (await get(rakib, '/meetings?when=upcoming')).body.data;
    expect(ops.items.find((m: { id: string }) => m.id === meetingId)).toMatchObject({ canChange: true, scheduledBy: { fullName: 'Lina' } });
    const sales = (await get(tanvir, '/meetings?when=upcoming')).body.data;
    expect(sales.items.find((m: { id: string }) => m.id === meetingId)).toMatchObject({ canChange: true, note: 'https://meet.example/abc' });
    expect((await get(outsider, '/meetings?when=upcoming')).body.data.items.find((m: { id: string }) => m.id === meetingId)).toBeUndefined();
  });

  it('Sales and Operation both reschedule (ADR 0077)', async () => {
    expect((await patch(rakib, `/meetings/${meetingId}`, { scheduledAt: inMinutes(200) })).status).toBe(200);
    expect((await patch(tanvir, `/meetings/${meetingId}`, { scheduledAt: inMinutes(20) })).status).toBe(200);
    expect((await notes('MEETING_CHANGED', 'meetingId', meetingId)).length).toBeGreaterThan(0);
  });

  it('reminds both teams once, 30 minutes before', async () => {
    expect(await sendProjectMeetingReminders()).toBeGreaterThanOrEqual(1);
    const told = (await notes('MEETING_REMINDER', 'meetingId', meetingId)).map((n) => n.recipientId);
    // T-281: Sales holder and Head only; a member without the profile and a Manager hear nothing.
    for (const u of [rakib, sumaiya, imran, tanvir, lina]) expect(told).toContain(u.id);
    for (const u of [nadia, mona, outsider]) expect(told).not.toContain(u.id);
    await sendProjectMeetingReminders();
    expect((await notes('MEETING_REMINDER', 'meetingId', meetingId)).length).toBe(told.length);
  });

  it('reminds them again 10 minutes before, once, and after a reschedule starts over (ADR 0103)', async () => {
    const count = async () => (await notes('MEETING_REMINDER', 'meetingId', meetingId)).length;
    const first = await count();
    const { scheduledAt } = await prisma.updateMeeting.findUniqueOrThrow({ where: { id: meetingId }, select: { scheduledAt: true } });
    const nineBefore = new Date(scheduledAt.getTime() - 9 * 60_000);
    await sendProjectMeetingReminders(nineBefore);
    expect(await count()).toBe(first * 2);
    const last = await prisma.notification.findMany({ where: { type: 'MEETING_REMINDER', AND: [{ payload: { path: ['meetingId'], equals: meetingId } }, { payload: { path: ['minutes'], equals: 10 } }] }, select: { payload: true } });
    expect(last).toHaveLength(first);
    expect((last[0].payload as { text: string }).text).toContain('Meeting in 10 minutes');
    await sendProjectMeetingReminders(nineBefore);
    expect(await count()).toBe(first * 2);
    // Moved to 5 minutes from now: one reminder, the last one.
    expect((await patch(tanvir, `/meetings/${meetingId}`, { scheduledAt: inMinutes(5) })).status).toBe(200);
    await sendProjectMeetingReminders();
    await sendProjectMeetingReminders();
    expect(await count()).toBe(first * 3);
  });

  it('cancel leaves a note and the meeting leaves the list', async () => {
    expect((await patch(lina, `/meetings/${meetingId}`, { cancel: true })).status).toBe(200);
    expect((await view(lina)).events.at(-1)).toMatchObject({ type: 'MEETING_CANCELLED' });
    expect((await get(lina, '/meetings?when=upcoming')).body.data.items.find((m: { id: string }) => m.id === meetingId)).toBeUndefined();
  });
});

// ADR 0102 §16: an issue is resolved by the Operation Lead or Manager, or the Super Admin. The assigned member may
// only start work. The Sales side, Viewers and outsiders are refused.
describe('who may change issues and meetings', () => {
  it('issue status: the Operation Lead and Manager may; Sales, other members, Viewer and outsider may not', async () => {
    const id = (await post(lina, `/projects/${harbor}/issues`, { reason: 'CLIENT_UNHAPPY', attachments: [shotBy(lina)] })).body.data.issueId;
    expect((await issueStatus(rakib, id, 'RESOLVED', 'x', 0)).status).toBe(403);
    expect((await issueStatus(rakib, id, 'DISPUTE', 'x', 0)).status).toBe(403);
    for (const who of [tanvir, salesMgr]) for (const to of ['WIP', 'RESOLVED', 'CANCELLED']) expect((await issueStatus(who, id, to, 'x', 0)).status).toBe(403);
    expect((await issueStatus(lina, id, 'RESOLVED', 'x', 0)).status).toBe(403);
    expect((await issueStatus(sumaiya, id, 'WIP', 'x', 0)).status).toBe(403);
    expect((await issueStatus(sumaiya, id, 'RESOLVED', 'x', 0)).status).toBe(403);
    expect((await issueStatus(viewer, id, 'WIP', 'x', 0)).status).toBe(403);
    expect((await issueStatus(outsider, id, 'WIP', 'x', 0)).status).toBe(404);
    const steps: [U, string][] = [[rakib, 'WIP'], [imran, 'DISPUTE'], [mona, 'RESOLVED']];
    for (const [i, [who, to]] of steps.entries()) expect((await issueStatus(who, id, to, 'moving it', i)).status).toBe(200);
    // Super Admin keeps its allowance.
    expect((await issueStatus(admin, id, 'WIP', 'reopened', steps.length)).status).toBe(200);
  });

  it('issue flags on the Issues page follow the rule', async () => {
    const id = (await post(tanvir, `/projects/${harbor}/issues`, { reason: 'LONG_NO_UPDATE', attachments: [shotBy(tanvir)] })).body.data.issueId;
    const flag = async (who: U) => (await get(who, `/issues?filter=open&projectId=${harbor}`)).body.data.items.find((i: { id: string }) => i.id === id)?.canChangeStatus;
    // Tanvir raised it (may cancel) and Rakib has the order (may start work).
    for (const who of [tanvir, rakib, imran, mona, admin]) expect(await flag(who)).toBe(true);
    for (const who of [lina, salesMgr, sumaiya, viewer]) expect(await flag(who)).toBe(false);
    expect(await flag(outsider)).toBeUndefined();
  });

  it('meetings: anyone who sees the project may reschedule or cancel, a Viewer may not (ADR 0077)', async () => {
    const meetingId = (await post(lina, `/projects/${harbor}/meetings`, { scheduledAt: inMinutes(300) })).body.data.meetingId;
    const flag = async (who: U) => (await get(who, '/meetings?when=upcoming')).body.data.items.find((m: { id: string }) => m.id === meetingId)?.canChange;
    for (const who of [tanvir, lina, salesMgr, imran, mona, rakib, sumaiya, admin]) expect(await flag(who)).toBe(true);
    expect(await flag(viewer)).toBe(false);
    expect(await flag(outsider)).toBeUndefined();

    expect((await patch(viewer, `/meetings/${meetingId}`, { scheduledAt: inMinutes(310) })).status).toBe(403);
    expect((await patch(outsider, `/meetings/${meetingId}`, { scheduledAt: inMinutes(310) })).status).toBe(404);
    for (const [i, who] of [tanvir, lina, salesMgr, imran, mona, rakib, sumaiya, admin].entries()) {
      expect((await patch(who, `/meetings/${meetingId}`, { scheduledAt: inMinutes(320 + i) })).status).toBe(200);
    }
    // The Operation Lead's change is filed under Operation.
    const ev = await prisma.workEvent.findFirst({ where: { projectId: harbor, type: 'MEETING_CHANGED', actorId: imran.id }, orderBy: { id: 'desc' } });
    expect(ev).toMatchObject({ meta: { side: 'OPERATION' } });
    expect((await patch(viewer, `/meetings/${meetingId}`, { cancel: true })).status).toBe(403);
    expect((await patch(rakib, `/meetings/${meetingId}`, { cancel: true })).status).toBe(200);

    const second = (await post(lina, `/projects/${harbor}/meetings`, { scheduledAt: inMinutes(400) })).body.data.meetingId;
    expect((await patch(imran, `/meetings/${second}`, { cancel: true })).status).toBe(200);
  });
});
