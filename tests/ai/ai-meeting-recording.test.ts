import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-316 / ADR 0063: a meeting recording becomes a transcript, a 5-line summary and action items. Upload rules,
// tasks for the order's assignee (once), the morning reminder (once), and the transcript kept out of logs and ai_calls.

const store = vi.hoisted(() => ({ head: null as { size: number; contentType: string | null } | null, bytes: Buffer.concat([Buffer.from('ID3'), Buffer.from('fake-audio')]) }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d),
}));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => store.head,
  getObjectBytes: async () => ({ bytes: store.bytes, contentType: 'audio/mpeg' }),
  copyObject: async () => undefined,
  putObject: async () => undefined,
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import type { AiProvider, AiRequest } from '../../src/modules/Ai/ai.provider';
import { setAiProviderForTests } from '../../src/modules/Ai/ai.provider';
import { aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { MEETING_RECORDING, RECORDING_MAX_BYTES, createMeetingTasks, sniffAudio } from '../../src/modules/Ai/features/meetingRecording';
import { sendMissingRecordingReminders } from '../../src/modules/MeetingRecording/meetingRecording.service';
import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MR-${tag}-${name}`, fullName: `${name} ${tag}`, email: `mr-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const TRANSCRIPT = `Speaker 1: TRANSCRIPT-SECRET-${tag} we need a blue header.`;
const ITEMS = ['Make the header blue', 'Send the logo draft by Friday', 'Ask the client for the domain'];
const answer = JSON.stringify({ transcript: TRANSCRIPT, summary: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'], actionItems: ITEMS });
const asked: AiRequest[] = [];
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return { text: `\`\`\`json\n${answer}\n\`\`\``, tokensIn: 900, tokensOut: 300 };
  },
};

// Far in the future, so the reminder job sees only this file's meetings.
const FUTURE = Date.UTC(2300 + Math.floor(Math.random() * 600), 5, 10, 3, 0, 0); // 09:00 Asia/Dhaka
const HOUR = 3_600_000;

let lead: U, assignee: U, stranger: U, admin: U;
const units: string[] = [];
let sourceId = '';
let projectId = '';
let orderId = '';
const meetings: Record<string, string> = {};
let savedSettings: { key: string; value: unknown; updatedById: string | null }[] = [];
const logged: string[] = [];

const dept = async () => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const meeting = async (name: string, scheduledAt: Date) => {
  meetings[name] = (await prisma.updateMeeting.create({ data: { projectId, orderId, scheduledAt, createdById: lead.id }, select: { id: true } })).id;
};
const uploadUrl = (u: U, m: string, body: Record<string, unknown>) => request(app).post(`/api/v1/work/meetings/${meetings[m]}/recording/upload-url`).set(auth(u.id)).send(body);
const attach = (u: U, m: string, key: string) => request(app).post(`/api/v1/work/meetings/${meetings[m]}/recording`).set(auth(u.id)).send({ key });

beforeAll(async () => {
  savedSettings = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({ key: r.key, value: r.value, updatedById: r.updatedById }));
  [lead, assignee, stranger, admin] = await Promise.all([mk('Lead'), mk('Assignee'), mk('Stranger'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const line = await unit('Ops line', 'SERVICE_LINE', await dept());
  const team = await unit('Recorders', 'TEAM', line);
  const otherTeam = await unit('Elsewhere', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: lead.id, unitId: team, position: 'HEAD' },
      { userId: assignee.id, unitId: team },
      { userId: stranger.id, unitId: otherTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `mr ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `MR-${tag}`, projectKey: `client-mr-${tag}|mr_${tag}`, sourceId, rowHash: 'h', profileName: `mr_${tag}`, clientUserId: `client-mr-${tag}`, name: `Recorded ${tag}`,
        deliveredBy: 'x', teamId: team, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  orderId = (
    await prisma.order.create({
      data: { projectId, orderKey: `MR-${tag}-1`, orderNumber: `MR-${tag}-1`, kamStatus: 'WIP', deliveredByTeamId: team, opsStage: 'IN_PROGRESS', assigneeId: assignee.id },
      select: { id: true },
    })
  ).id;
  await meeting('past', new Date(Date.now() - HOUR));
  await meeting('future', new Date(Date.now() + 24 * HOUR));
  // For the reminder: yesterday (no recording), yesterday (with one), two weeks back, today.
  await meeting('yesterday', new Date(FUTURE - 20 * HOUR));
  await meeting('recorded', new Date(FUTURE - 21 * HOUR));
  await meeting('old', new Date(FUTURE - 14 * 24 * HOUR));
  await meeting('today', new Date(FUTURE - 2 * HOUR));
  await prisma.meetingRecording.create({ data: { meetingId: meetings.recorded, key: `meeting-recording/${projectId}/${meetings.recorded}/${randomUUID()}.mp3`, contentType: 'audio/mpeg', size: 10, uploadedById: lead.id } });
  setAiProviderForTests(spy);
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

beforeEach(async () => {
  asked.length = 0;
  aiRateLimitStore.clear();
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  for (const [key, value] of [[AI_ENABLED_KEY, true], [AI_CAP_KEY, 1000]] as const) {
    await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  setAiProviderForTests(null);
  const userIds = [lead, assignee, stranger, admin].map((u) => u.id);
  await prisma.aiResult.deleteMany({ where: { OR: [{ projectId }, { userId: { in: userIds } }] } });
  await prisma.aiCall.deleteMany({ where: { OR: [{ projectId }, { userId: { in: userIds } }] } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of savedSettings) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId } });
  await prisma.order.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('meeting recording upload', () => {
  it('signs only audio up to 14 MB, for people who see the project, after the meeting', async () => {
    expect((await uploadUrl(lead, 'past', { contentType: 'video/mp4', size: 1000 })).status).toBe(400);
    expect((await uploadUrl(lead, 'past', { contentType: 'audio/mpeg', size: RECORDING_MAX_BYTES + 1 })).status).toBe(400);
    expect((await uploadUrl(stranger, 'past', { contentType: 'audio/mpeg', size: 1000 })).status).toBe(404);
    expect((await uploadUrl(lead, 'future', { contentType: 'audio/mpeg', size: 1000 })).status).toBe(400);
    for (const t of ['audio/mpeg', 'audio/x-m4a', 'audio/wav', 'audio/ogg', 'audio/webm']) {
      const res = await uploadUrl(lead, 'past', { contentType: t, size: RECORDING_MAX_BYTES });
      expect(res.status).toBe(200);
      expect(res.body.data.key.startsWith(`meeting-recording/${projectId}/${meetings.past}/`)).toBe(true);
    }
  });

  it('attach checks the key, the stored type and size', async () => {
    const otherKey = `meeting-recording/${projectId}/${meetings.future}/${randomUUID()}.mp3`;
    expect((await attach(lead, 'past', otherKey)).status).toBe(400);
    const key = (await uploadUrl(lead, 'past', { contentType: 'audio/mpeg', size: 5000 })).body.data.key as string;
    expect((await attach(stranger, 'past', key)).status).toBe(404);
    store.head = null;
    expect((await attach(lead, 'past', key)).status).toBe(400);
    store.head = { size: RECORDING_MAX_BYTES + 1, contentType: 'audio/mpeg' };
    expect((await attach(lead, 'past', key)).status).toBe(400);
    store.head = { size: 5000, contentType: 'application/pdf' };
    expect((await attach(lead, 'past', key)).status).toBe(400);
    expect(await prisma.meetingRecording.count({ where: { meetingId: meetings.past } })).toBe(0);
  });
});

describe('meeting recording AI run', () => {
  let resultId = '';

  it('saves the recording, sends the audio inline, and makes tasks for the order assignee', async () => {
    const key = (await uploadUrl(lead, 'past', { contentType: 'audio/mpeg', size: 5000 })).body.data.key as string;
    store.head = { size: 5000, contentType: 'audio/mpeg' };
    const res = await attach(lead, 'past', key);
    expect(res.status).toBe(200);
    resultId = res.body.data.resultId;
    expect(resultId).toBeTruthy();

    await runAiJob(resultId);
    expect(asked).toHaveLength(1);
    expect(asked[0].files).toEqual([{ mimeType: 'audio/mp3', dataBase64: store.bytes.toString('base64') }]);
    expect((await prisma.aiResult.findUniqueOrThrow({ where: { id: resultId } })).status).toBe('OK');

    const tasks = await prisma.meetingTask.findMany({ where: { meetingId: meetings.past }, orderBy: { position: 'asc' } });
    expect(tasks.map((t) => t.text)).toEqual(ITEMS);
    expect(tasks.every((t) => t.assigneeId === assignee.id && t.orderId === orderId)).toBe(true);

    const view = await request(app).get(`/api/v1/work/meetings/${meetings.past}/recording`).set(auth(lead.id));
    expect(view.status).toBe(200);
    expect(view.body.data.result.summary).toHaveLength(5);
    expect(view.body.data.result.transcript).toContain('blue header');
    expect(view.body.data.assignee.id).toBe(assignee.id);
    expect((await request(app).get(`/api/v1/work/meetings/${meetings.past}/recording`).set(auth(stranger.id))).status).toBe(404);
  });

  it('a second run adds no tasks', async () => {
    const again = await request(app).post('/api/v1/ai/runs').set(auth(lead.id)).send({ feature: MEETING_RECORDING, projectId, input: { meetingId: meetings.past } });
    expect(again.status).toBe(202);
    await runAiJob(again.body.data.resultId);
    expect((await prisma.aiResult.findUniqueOrThrow({ where: { id: again.body.data.resultId } })).status).toBe('OK');
    expect(await createMeetingTasks(prisma, meetings.past, { orderId, assigneeId: assignee.id }, ['Something new'])).toBe(0);
    expect(await prisma.meetingTask.count({ where: { meetingId: meetings.past } })).toBe(ITEMS.length);
  });

  it('T-318: a stored file that is not audio of its type is never sent to the provider', async () => {
    const real = store.bytes;
    store.bytes = Buffer.from('%PDF-1.7 not audio at all');
    try {
      const res = await request(app).post('/api/v1/ai/runs').set(auth(lead.id)).send({ feature: MEETING_RECORDING, projectId, input: { meetingId: meetings.past } });
      expect(res.status).toBe(202);
      await runAiJob(res.body.data.resultId);
      expect(asked).toHaveLength(0);
      expect((await prisma.aiResult.findUniqueOrThrow({ where: { id: res.body.data.resultId } })).status).toBe('FAILED');
    } finally {
      store.bytes = real;
    }
    expect(sniffAudio(Buffer.from('OggS    '))).toBe('ogg');
    expect(sniffAudio(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0]))).toBe('webm');
    expect(sniffAudio(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]))).toBe('wav');
    expect(sniffAudio(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A ')]))).toBe('m4a');
    expect(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe('mp3');
    expect(sniffAudio(Buffer.from('<html>'))).toBeNull();
  });

  it('only the assignee sees and ticks the tasks', async () => {
    const mine = await request(app).get('/api/v1/work/meeting-tasks').set(auth(assignee.id));
    expect(mine.status).toBe(200);
    const ids = (mine.body.data as { id: string; text: string }[]).filter((t) => ITEMS.includes(t.text)).map((t) => t.id);
    expect(ids).toHaveLength(ITEMS.length);
    expect((await request(app).patch(`/api/v1/work/meeting-tasks/${ids[0]}`).set(auth(lead.id)).send({ done: true })).status).toBe(404);
    const done = await request(app).patch(`/api/v1/work/meeting-tasks/${ids[0]}`).set(auth(assignee.id)).send({ done: true });
    expect(done.status).toBe(200);
    expect(done.body.data.done).toBe(true);
  });

  it('keeps the transcript out of ai_calls and the logs', async () => {
    const calls = await prisma.aiCall.findMany({ where: { projectId } });
    expect(calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(`TRANSCRIPT-SECRET-${tag}`);
    expect(logged.join('\n')).not.toContain(`TRANSCRIPT-SECRET-${tag}`);
  });
});

describe('missing recording reminder', () => {
  const sentFor = (name: string) =>
    prisma.notification.findMany({ where: { type: NOTIFICATION_TYPE.MEETING_RECORDING_MISSING, payload: { path: ['meetingId'], equals: meetings[name] } }, select: { recipientId: true, payload: true } });

  it('goes once, in the morning after, to the scheduler and the assignee', async () => {
    const now = new Date(FUTURE);
    expect(await sendMissingRecordingReminders(now)).toBe(1);
    const rows = await sentFor('yesterday');
    expect(rows.map((r) => r.recipientId).sort()).toEqual([lead.id, assignee.id].sort());
    expect((rows[0].payload as { text: string }).text).toBe(`No recording yet for yesterday's meeting on client-mr-${tag}`);
    for (const m of ['recorded', 'old', 'today']) expect(await sentFor(m)).toHaveLength(0);

    expect(await sendMissingRecordingReminders(new Date(FUTURE + HOUR))).toBe(0);
    expect(await sentFor('yesterday')).toHaveLength(2);
  });
});
