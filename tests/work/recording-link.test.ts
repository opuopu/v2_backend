import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-355 / ADR 0092: a meeting's recording is a link the Sales team adds. Uploads answer 410; the morning reminder
// counts a link as done and goes to the Sales side.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => null,
  getObjectBytes: async () => null,
  copyObject: async () => undefined,
  putObject: async () => undefined,
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { sendMissingRecordingReminders } from '../../src/modules/MeetingRecording/meetingRecording.service';
import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';
import { dropHolds, holdProfile } from '../helpers/hold';
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `RL-${tag}-${name}`, fullName: `${name} ${tag}`, email: `rl-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const FUTURE = Date.UTC(2300 + Math.floor(Math.random() * 600), 5, 10, 3, 0, 0); // 09:00 Asia/Dhaka
const HOUR = 3_600_000;

let salesA: U, salesLead: U, salesB: U, opsMember: U, opsLead: U, admin: U, viewer: U;
const units: string[] = [];
const holdShifts: string[] = [];
let sourceId = '';
let projectId = '';
let profileId = '';
const meetings: Record<string, string> = {};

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
const meeting = async (name: string, scheduledAt: Date) => {
  meetings[name] = (await prisma.updateMeeting.create({ data: { projectId, scheduledAt, createdById: salesA.id }, select: { id: true } })).id;
};
const put = (u: U, m: string, body: unknown) => request(app).put(`/api/v1/work/meetings/${meetings[m]}/recording-link`).set(auth(u.id)).send(body as object);
const view = (u: U, m: string) => request(app).get(`/api/v1/work/meetings/${meetings[m]}/recording`).set(auth(u.id));
const linkOf = async (m: string) => prisma.updateMeeting.findUniqueOrThrow({ where: { id: meetings[m] }, select: { recordingLink: true, recordingLinkById: true, recordingLinkAt: true } });

beforeAll(async () => {
  [salesA, salesLead, salesB, opsMember, opsLead] = await Promise.all(['SalesA', 'SalesLead', 'SalesB', 'OpsMember', 'OpsLead'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const opsLine = await unit('RL ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const squad = await unit('RL squad', 'TEAM', opsLine);
  const salesLine = await unit('RL sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('RL sales A', 'TEAM', salesLine);
  const teamB = await unit('RL sales B', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: salesA.id, unitId: teamA },
      { userId: salesLead.id, unitId: teamA, position: 'HEAD' },
      { userId: salesB.id, unitId: teamB },
      { userId: opsMember.id, unitId: squad },
      { userId: opsLead.id, unitId: squad, position: 'HEAD' },
    ],
  });
  profileId = (await prisma.profile.create({ data: { name: `rl_${tag}`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, salesA.id, profileId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `rl ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `RL-${tag}`, projectKey: `client-rl-${tag}|rl_${tag}`, sourceId, rowHash: 'h', profileName: `rl_${tag}`, profileId, clientUserId: `client-rl-${tag}`, name: `Linked ${tag}`,
        deliveredBy: 'x', teamId: squad, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await linkOpsMembers(prisma, { id: projectId }, [opsMember.id], true);
  await meeting('past', new Date(Date.now() - HOUR));
  await meeting('old-upload', new Date(Date.now() - 2 * HOUR));
  await prisma.meetingRecording.create({ data: { meetingId: meetings['old-upload'], key: `meeting-recording/${projectId}/${meetings['old-upload']}/${randomUUID()}.mp3`, contentType: 'audio/mpeg', size: 10, uploadedById: salesA.id } });
  // For the reminder: yesterday with nothing, yesterday with a link, yesterday with an older upload.
  await meeting('yesterday', new Date(FUTURE - 20 * HOUR));
  await meeting('linked', new Date(FUTURE - 21 * HOUR));
  await meeting('uploaded', new Date(FUTURE - 22 * HOUR));
  await prisma.updateMeeting.update({ where: { id: meetings.linked }, data: { recordingLink: 'https://zoom.example/rec/1' } });
  await prisma.meetingRecording.create({ data: { meetingId: meetings.uploaded, key: `meeting-recording/${projectId}/${meetings.uploaded}/${randomUUID()}.mp3`, contentType: 'audio/mpeg', size: 10, uploadedById: salesA.id } });
});

afterAll(async () => {
  const userIds = [salesA, salesLead, salesB, opsMember, opsLead, admin, viewer].map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('PUT /work/meetings/:id/recording-link', () => {
  it('a Sales member, the Sales Lead and Super Admin set and replace it', async () => {
    for (const [i, u] of [salesA, salesLead, admin].entries()) {
      const link = `https://drive.example/rec/${i}`;
      const res = await put(u, 'past', { link });
      expect(res.status).toBe(200);
      expect(res.body.data.recordingLink).toBe(link);
      const row = await linkOf('past');
      expect(row.recordingLink).toBe(link);
      expect(row.recordingLinkById).toBe(u.id);
      expect(row.recordingLinkAt).toBeTruthy();
    }
    const got = await view(salesA, 'past');
    expect(got.status).toBe(200);
    expect(got.body.data.recordingLink).toBe('https://drive.example/rec/2');
    expect(got.body.data.canSetRecordingLink).toBe(true);
  });

  it('Operation member, Operation Lead and a Viewer get 403 but can read the link', async () => {
    for (const u of [opsMember, opsLead, viewer]) {
      expect((await put(u, 'past', { link: 'https://drive.example/nope' })).status).toBe(403);
      const got = await view(u, 'past');
      expect(got.status).toBe(200);
      expect(got.body.data.canSetRecordingLink).toBe(false);
      expect(got.body.data.recordingLink).toBe('https://drive.example/rec/2');
    }
  });

  it('another Sales team gets 404', async () => {
    expect((await put(salesB, 'past', { link: 'https://drive.example/x' })).status).toBe(404);
    expect((await view(salesB, 'past')).status).toBe(404);
  });

  it('a bad link gets 400 and changes nothing', async () => {
    for (const link of ['http://drive.example/x', 'drive.example/x', 'https://nodot', `https://drive.example/${'a'.repeat(490)}`, 'javascript:alert(1)']) {
      expect((await put(salesA, 'past', { link })).status).toBe(400);
    }
    expect((await put(salesA, 'past', {})).status).toBe(400);
    expect((await put(salesA, 'past', { link: 'https://drive.example/x', extra: 1 })).status).toBe(400);
    expect((await linkOf('past')).recordingLink).toBe('https://drive.example/rec/2');
  });

  it('an empty link clears it', async () => {
    const res = await put(salesLead, 'past', { link: '  ' });
    expect(res.status).toBe(200);
    expect(await linkOf('past')).toEqual({ recordingLink: null, recordingLinkById: null, recordingLinkAt: null });
  });

  it('the meetings list carries the link and the flag', async () => {
    await put(salesA, 'past', { link: 'https://drive.example/listed' });
    const list = async (u: U) =>
      ((await request(app).get(`/api/v1/work/meetings?when=past&projectId=${projectId}`).set(auth(u.id))).body.data.items as { id: string; recordingLink: string | null; canSetRecordingLink: boolean }[]).find((m) => m.id === meetings.past);
    expect(await list(salesA)).toMatchObject({ recordingLink: 'https://drive.example/listed', canSetRecordingLink: true });
    expect(await list(opsLead)).toMatchObject({ recordingLink: 'https://drive.example/listed', canSetRecordingLink: false });
  });
});

describe('uploads have stopped', () => {
  it('upload-url and attach answer 410', async () => {
    const a = await request(app).post(`/api/v1/work/meetings/${meetings.past}/recording/upload-url`).set(auth(salesA.id)).send({ contentType: 'audio/mpeg', size: 100 });
    expect(a.status).toBe(410);
    expect(a.body.message).toBe('Recordings are added as a link.');
    const b = await request(app).post(`/api/v1/work/meetings/${meetings.past}/recording`).set(auth(salesA.id)).send({ key: 'x' });
    expect(b.status).toBe(410);
    expect(b.body.message).toBe('Recordings are added as a link.');
  });

  it('an older upload can still be opened', async () => {
    const got = await view(opsMember, 'old-upload');
    expect(got.status).toBe(200);
    expect(got.body.data.recording.url).toMatch(/^https:\/\/s3\.test\/get\/meeting-recording\//);
    expect(got.body.data.recordingLink).toBeNull();
  });
});

describe('missing recording reminder', () => {
  const sentFor = (name: string) =>
    prisma.notification.findMany({ where: { type: NOTIFICATION_TYPE.MEETING_RECORDING_MISSING, payload: { path: ['meetingId'], equals: meetings[name] } }, select: { recipientId: true } });

  it('a link or an older upload counts as done; the rest goes once to the Sales side', async () => {
    expect(await sendMissingRecordingReminders(new Date(FUTURE))).toBe(1);
    const to = (await sentFor('yesterday')).map((r) => r.recipientId);
    expect(to).toEqual(expect.arrayContaining([salesA.id, salesLead.id]));
    expect(to).not.toContain(opsMember.id);
    expect(to).not.toContain(opsLead.id);
    for (const m of ['linked', 'uploaded']) expect(await sentFor(m)).toHaveLength(0);
    expect(await sendMissingRecordingReminders(new Date(FUTURE + HOUR))).toBe(0);
  });
});
