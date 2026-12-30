import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0105: resolved issues and past meetings are deleted for good; the days come from the env.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { loadConfig } from '../../src/config';
import { prisma } from '../../src/lib/prisma';
import { issuesDue, meetingsDue, removeOldIssues, removeOldMeetings } from '../../src/modules/File/issueMeeting.retention';

const tag = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY);
const limit = ago(30);
let user = '';
let line = '';
let dept: string | null = null;
let projectId = '';
const only = () => ({ projectIds: [projectId] });

beforeAll(async () => {
  user = (await prisma.user.create({ data: { employeeId: `RT-${tag}`, fullName: 'Rita', email: `rt-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  if (!found) dept = (await prisma.orgUnit.create({ data: { name: `Dept ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  line = (await prisma.orgUnit.create({ data: { name: `Line ${tag}`, type: 'SERVICE_LINE', parentId: found?.id ?? dept }, select: { id: true } })).id;
  projectId = (await prisma.project.create({ data: { name: `Rt ${tag}`, clientUserId: `rt ${tag}`, profileName: `rt_${tag}`, status: 'WIP', rowHash: 'h', lastSyncedAt: new Date() }, select: { id: true } })).id;
});
afterAll(async () => {
  await prisma.notification.deleteMany({ where: { recipientId: user } });
  await prisma.issueEntry.deleteMany({ where: { createdById: user } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.orgUnit.deleteMany({ where: { id: line } });
  if (dept) await prisma.orgUnit.deleteMany({ where: { id: dept } });
  await prisma.user.deleteMany({ where: { id: user } });
  await prisma.$disconnect();
});

const notice = (over: object) => prisma.notification.create({ data: { recipientId: user, type: 'x', payload: { projectId, ...over }, projectId }, select: { id: true } });
const issue = async (status: 'OPEN' | 'WIP' | 'DISPUTE' | 'CANCELLED' | 'RESOLVED', changed: Date | null, created = ago(200)) => {
  const { id } = await prisma.issueEntry.create({
    data: { orderNumber: `RT-${tag}`, projectId, clientName: 'c', serviceLineId: line, summary: status, createdById: user, status, statusChangedAt: changed, createdAt: created },
    select: { id: true },
  });
  const act = await prisma.issueActivity.create({ data: { issueId: id, type: 'ISSUE_CREATED', actorId: user }, select: { id: true } });
  const key = `ISSUE_ATTACHMENT/${user}/${randomUUID()}-a.png`;
  await prisma.issueAttachment.create({ data: { issueId: id, activityId: act.id, key, name: 'a.png', contentType: 'image/png', size: 5, uploadedById: user } });
  await prisma.workEvent.create({ data: { projectId, type: 'ISSUE_RAISED', actorId: user, meta: { issueId: id } } });
  await notice({ issueId: id });
  return { id, key };
};
const linesOf = async (key: string, id: string) =>
  (await prisma.workEvent.count({ where: { projectId, meta: { path: [key], equals: id } } })) + (await prisma.notification.count({ where: { projectId, payload: { path: [key], equals: id } } }));

describe('resolved issues', () => {
  it('go 30 days after they were resolved, with files, chat lines and notifications; every other issue stays', async () => {
    const old = await issue('RESOLVED', ago(31));
    const stay = [await issue('RESOLVED', ago(29)), await issue('OPEN', null), await issue('WIP', ago(90)), await issue('DISPUTE', ago(90)), await issue('CANCELLED', ago(90)), await issue('RESOLVED', null)];
    expect((await issuesDue(limit, [projectId])).map((i) => i.id)).toEqual([old.id]);

    // The file could not be deleted: nothing is lost, the next night tries again.
    expect(await removeOldIssues(limit, { ...only(), remove: async () => Promise.reject(new Error('storage down')) })).toEqual({ removed: 0, failed: 1 });
    expect(await prisma.issueEntry.count({ where: { id: old.id } })).toBe(1);

    const gone: string[] = [];
    expect(await removeOldIssues(limit, { ...only(), remove: async (k) => void gone.push(k) })).toEqual({ removed: 1, failed: 0 });
    expect(gone).toEqual([old.key]);
    expect(await prisma.issueEntry.count({ where: { id: old.id } })).toBe(0);
    expect(await prisma.issueActivity.count({ where: { issueId: old.id } })).toBe(0);
    expect(await linesOf('issueId', old.id)).toBe(0);
    expect(await prisma.issueEntry.count({ where: { id: { in: stay.map((i) => i.id) } } })).toBe(stay.length);
    for (const i of stay) expect(await linesOf('issueId', i.id)).toBe(2);
  });

  it('an issue opened again before the delete itself stays', async () => {
    const i = await issue('RESOLVED', ago(40));
    await removeOldIssues(limit, { ...only(), remove: async () => void (await prisma.issueEntry.update({ where: { id: i.id }, data: { status: 'WIP', statusChangedAt: new Date() } })) });
    expect(await prisma.issueEntry.count({ where: { id: i.id } })).toBe(1);
    expect(await linesOf('issueId', i.id)).toBe(2);
  });
});

describe('past meetings', () => {
  const meeting = async (scheduledAt: Date) => {
    const { id } = await prisma.updateMeeting.create({ data: { projectId, scheduledAt, createdById: user, createdAt: ago(200) }, select: { id: true } });
    const item = await prisma.workItem.create({ data: { projectId, kind: 'MEETING', fromSide: 'SALES', status: 'NEW', body: 'Call', createdById: user, meetingId: id }, select: { id: true } });
    await prisma.workEvent.create({ data: { projectId, type: 'MEETING_CHANGED', actorId: user, meta: { meetingId: id } } });
    await notice({ meetingId: id });
    return { id, item: item.id };
  };

  it('go 30 days after their own date, with their recording and messages; newer and coming ones stay', async () => {
    const old = await meeting(ago(31));
    const recent = await meeting(ago(29));
    const coming = await meeting(ago(-2));
    const talk = await prisma.workItem.create({ data: { projectId, kind: 'WORK_UPDATE', fromSide: 'SALES', status: 'NEW', body: 'Hello', createdById: user, createdAt: ago(100) }, select: { id: true } });
    const recording = `MEETING_RECORDING/${projectId}/${randomUUID()}.mp3`;
    await prisma.meetingRecording.create({ data: { meetingId: old.id, key: recording, contentType: 'audio/mpeg', size: 5, uploadedById: user } });
    expect((await meetingsDue(limit, [projectId])).map((m) => m.id)).toEqual([old.id]);
    const gone: string[] = [];
    expect(await removeOldMeetings(limit, { ...only(), remove: async (k) => void gone.push(k) })).toEqual({ removed: 1, failed: 0 });
    expect(gone).toEqual([recording]);
    expect(await prisma.updateMeeting.findMany({ where: { projectId }, orderBy: { scheduledAt: 'asc' }, select: { id: true } })).toEqual([{ id: recent.id }, { id: coming.id }]);
    expect(await linesOf('meetingId', old.id)).toBe(0);
    expect(await linesOf('meetingId', recent.id)).toBe(2);
    const left = (await prisma.workItem.findMany({ where: { projectId }, select: { id: true } })).map((i) => i.id).sort();
    expect(left).toEqual([recent.item, coming.item, talk.id].sort());
  });
});

it('the days come from the env: 30, 30, 60 and 90 when empty, 1 to 180, anything else stops the server', () => {
  const days = (over: Record<string, string>) => loadConfig({ ...process.env, ...over }).retention_days;
  const none = { BDT_RETENTION_DAYS: '', ISSUE_MEETING_RETENTION_DAYS: ' ', MESSAGE_FILE_RETENTION_DAYS: '', DC_FILE_RETENTION_DAYS: '' };
  expect(days(none)).toEqual({ bdt: 30, issueMeeting: 30, messageFile: 60, dcFile: 90 });
  expect(days({ BDT_RETENTION_DAYS: '1', ISSUE_MEETING_RETENTION_DAYS: '180', MESSAGE_FILE_RETENTION_DAYS: '120', DC_FILE_RETENTION_DAYS: '45' })).toEqual({ bdt: 1, issueMeeting: 180, messageFile: 120, dcFile: 45 });
  for (const bad of ['0', '-1', '181', '1.5', 'ten']) expect(() => days({ ...none, BDT_RETENTION_DAYS: bad }), bad).toThrow(/BDT_RETENTION_DAYS/);
  expect(() => days({ ...none, DC_FILE_RETENTION_DAYS: '181' })).toThrow(/DC_FILE_RETENTION_DAYS/);
});
