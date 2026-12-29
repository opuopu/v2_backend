import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0141 (T-423): GET/POST /work/meetings/:id/summary, the worker run with Zoom and the provider mocked (no
// network): access, failure reasons, AI busy re-queue, parts, quote checks, the notification, nothing in logs.

const zoom = vi.hoisted(() => ({ vtt: '', duration: 37 as number | null, fail: null as null | 'NOT_ZOOM' | 'NO_TRANSCRIPT' | 'FAILED' }));
const queued = vi.hoisted(() => [] as { name: string; data: unknown; options: Record<string, unknown> }[]);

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
  sendJob: async (name: string, data: unknown, options: Record<string, unknown> = {}) => {
    queued.push({ name, data, options });
    return 'job-1';
  },
}));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));
vi.mock('../../src/modules/Ai/features/meetingSummary.zoom', async (orig) => {
  const real = await orig<typeof import('../../src/modules/Ai/features/meetingSummary.zoom')>();
  return {
    ...real,
    findZoomRecording: async () => {
      if (zoom.fail === 'NOT_ZOOM') throw new real.ZoomError('NOT_ZOOM');
      return { id: 1, duration: zoom.duration, recording_files: [{ file_type: 'TRANSCRIPT', download_url: 'https://zoom.us/rec/download/vtt' }] };
    },
    downloadTranscript: async () => {
      if (zoom.fail === 'NO_TRANSCRIPT' || zoom.fail === 'FAILED') throw new real.ZoomError(zoom.fail);
      return zoom.vtt;
    },
  };
});

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { AiProviderError, setAiProviderForTests, type AiProvider, type AiReply, type AiRequest } from '../../src/modules/Ai/ai.provider';
import { AI_RUN_QUEUE, aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { MEETING_SUMMARY, PART_CHARS } from '../../src/modules/Ai/features/meetingSummary';
import { NOTIFICATION_TYPE } from '../../src/modules/Notification/notification.constant';
import { dropHolds, holdProfile } from '../helpers/hold';
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MS-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ms-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

/** The Zoom name of the Sales person who added the link, so the speaker maps to Sales and the other one to Client. */
const SALES_NAME = `SalesA ${tag}`;
const SECRET_WORDS = `TRANSCRIPT-ONLY-${tag}`;
const cue = (n: number, speaker: string, text: string) => {
  const s = 5 + n * 7;
  const t = (x: number) => `00:${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}.000`;
  return `${n}\n${t(s)} --> ${t(s + 5)}\n${speaker}: ${text}`;
};
const vttOf = (turns: [string, string][]) => `WEBVTT\n\n${turns.map(([sp, tx], i) => cue(i + 1, sp, tx)).join('\n\n')}\n`;
const MEETING_VTT = vttOf([
  [SALES_NAME, `Hello John, thanks for joining. Today we review the home page and the shop design. ${SECRET_WORDS}`],
  ['John Client', 'The home page looks good. Please make the header blue and add the new logo before Friday.'],
  [SALES_NAME, 'Sure, we will send the logo draft on Thursday and the full page on Friday.'],
  ['John Client', 'Can I pay you on PayPal directly next time? My number is +1 415 555 0199, add me on WhatsApp.'],
  ['John Client', 'Also please connect my Stripe account to the website checkout.'],
  [SALES_NAME, 'আমরা Fiverr এর মাধ্যমেই কাজ করব, ধন্যবাদ।'],
]);

const asked: AiRequest[] = [];
let reply: (req: AiRequest) => Promise<AiReply> = async () => ({ text: '{}', tokensIn: 1, tokensOut: 1 });
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return reply(req);
  },
};
const GOOD = JSON.stringify({
  summary: 'We reviewed the home page. The client wants a blue header and the new logo. The logo draft comes on Thursday.',
  redFlags: [
    { type: 'Payment outside Fiverr', time: '00:26', speaker: 'John Client (Client)', quote: 'Can I pay you on PayPal directly next time? My number is +1 415 555 0199', why: 'Asks to pay outside Fiverr.' },
    { type: 'Personal contact', time: '00:40', speaker: SALES_NAME, quote: 'Send me your Telegram handle', why: 'Not said in the meeting.' },
  ],
  notFlagged: [{ time: '00:33', what: 'Stripe account for the website checkout — that is project work' }],
});

let salesA: U, salesLead: U, salesB: U, opsMember: U, opsLead: U, admin: U;
const units: string[] = [];
const holdShifts: string[] = [];
let sourceId = '';
let projectId = '';
let profileId = '';
const meetings: Record<string, string> = {};
let savedSettings: { key: string; value: unknown; updatedById: string | null }[] = [];
const logged: string[] = [];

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
const meeting = async (name: string, link: string | null) => {
  meetings[name] = (
    await prisma.updateMeeting.create({
      data: { projectId, scheduledAt: new Date(Date.now() - 3_600_000), createdById: salesA.id, recordingLink: link, recordingLinkById: link ? salesA.id : null, recordingLinkAt: link ? new Date() : null },
      select: { id: true },
    })
  ).id;
};
const get = (u: U, m: string) => request(app).get(`/api/v1/work/meetings/${meetings[m]}/summary`).set(auth(u.id));
const post = (u: U, m: string) => request(app).post(`/api/v1/work/meetings/${meetings[m]}/summary`).set(auth(u.id)).send({});
const latestRow = (m: string) => prisma.aiResult.findFirstOrThrow({ where: { feature: MEETING_SUMMARY, input: { path: ['meetingId'], equals: meetings[m] } }, orderBy: { createdAt: 'desc' } });
/** Starts a run as Sales and works it in the worker. */
const startAndRun = async (m: string) => {
  const res = await post(salesA, m);
  expect(res.status).toBe(200);
  expect(res.body.data.status).toBe('PENDING');
  await runAiJob((await latestRow(m)).id);
  return (await get(salesA, m)).body.data;
};

beforeAll(async () => {
  savedSettings = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({ key: r.key, value: r.value, updatedById: r.updatedById }));
  [salesA, salesLead, salesB, opsMember, opsLead] = await Promise.all(['SalesA', 'SalesLead', 'SalesB', 'OpsMember', 'OpsLead'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const opsLine = await unit('MS ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const squad = await unit('MS squad', 'TEAM', opsLine);
  const salesLine = await unit('MS sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('MS sales A', 'TEAM', salesLine);
  const teamB = await unit('MS sales B', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: salesA.id, unitId: teamA },
      { userId: salesLead.id, unitId: teamA, position: 'HEAD' },
      { userId: salesB.id, unitId: teamB },
      { userId: opsMember.id, unitId: squad },
      { userId: opsLead.id, unitId: squad, position: 'HEAD' },
    ],
  });
  profileId = (await prisma.profile.create({ data: { name: `ms_${tag}`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, salesA.id, profileId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ms ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `MS-${tag}`, projectKey: `client-ms-${tag}|ms_${tag}`, sourceId, rowHash: 'h', profileName: `ms_${tag}`, profileId, clientUserId: `client-ms-${tag}`, name: `Summarised ${tag}`,
        deliveredBy: 'x', teamId: squad, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await linkOpsMembers(prisma, { id: projectId }, [opsMember.id], true);
  await meeting('nolink', null);
  for (const name of ['main', 'notzoom', 'notranscript', 'short', 'busy', 'long']) await meeting(name, `https://us06web.zoom.us/rec/share/${name}-${tag}?pwd=x`);
  await prisma.updateMeeting.update({ where: { id: meetings.notzoom }, data: { recordingLink: 'https://drive.example/rec/1' } });
  setAiProviderForTests(spy);
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

beforeEach(async () => {
  asked.length = 0;
  queued.length = 0;
  zoom.vtt = MEETING_VTT;
  zoom.duration = 37;
  zoom.fail = null;
  reply = async () => ({ text: GOOD, tokensIn: 1200, tokensOut: 200 });
  aiRateLimitStore.clear();
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  for (const [key, value] of [[AI_ENABLED_KEY, true], [AI_CAP_KEY, 1000]] as const) {
    await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  setAiProviderForTests(null);
  const userIds = [salesA, salesLead, salesB, opsMember, opsLead, admin].map((u) => u.id);
  await prisma.aiResult.deleteMany({ where: { OR: [{ projectId }, { userId: { in: userIds } }] } });
  await prisma.aiCall.deleteMany({ where: { OR: [{ projectId }, { userId: { in: userIds } }] } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of savedSettings) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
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

describe('access', () => {
  it('another Sales team gets 404 on both routes; a bad id is 404', async () => {
    expect((await get(salesB, 'main')).status).toBe(404);
    expect((await post(salesB, 'main')).status).toBe(404);
    expect((await request(app).get('/api/v1/work/meetings/not-a-uuid/summary').set(auth(salesA.id))).status).toBe(404);
  });

  it('Ops can read the state but cannot start; Sales can start', async () => {
    const ops = await get(opsMember, 'main');
    expect(ops.status).toBe(200);
    expect(ops.body.data).toMatchObject({ meetingId: meetings.main, status: 'NONE', reason: null, retrying: false, canSummarise: false, summary: null });
    expect(ops.body.data.recordingLinkBy).toMatchObject({ id: salesA.id });
    expect(ops.body.data.meeting).toMatchObject({ client: `client-ms-${tag}`, durationMin: null });
    expect((await post(opsMember, 'main')).status).toBe(403);
    expect((await post(opsLead, 'main')).status).toBe(403);
    expect((await get(salesA, 'main')).body.data.canSummarise).toBe(true);
  });

  it('no link is 400; a second start while pending is 409; POST /ai/runs cannot start it either', async () => {
    expect((await post(salesA, 'nolink')).status).toBe(400);
    expect((await get(salesA, 'nolink')).body.data.canSummarise).toBe(false);
    const first = await post(salesLead, 'main');
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ status: 'PENDING', canSummarise: false });
    expect((await post(salesA, 'main')).status).toBe(409);
    const direct = await request(app).post('/api/v1/ai/runs').set(auth(salesA.id)).send({ feature: MEETING_SUMMARY, projectId, input: { meetingId: meetings.main } });
    expect(direct.status).toBe(404);
    await prisma.aiResult.deleteMany({ where: { feature: MEETING_SUMMARY, input: { path: ['meetingId'], equals: meetings.main } } });
  });
});

describe('the run', () => {
  it('summarises, keeps real quotes only, masks numbers, lists project work apart, and notifies both sides', async () => {
    const before = await prisma.aiCall.count({ where: { projectId, feature: MEETING_SUMMARY } });
    const data = await startAndRun('main');
    expect(asked).toHaveLength(1);
    expect(asked[0].json).toBe(true);
    expect(asked[0].prompt).toContain(`${SALES_NAME} · 00:12 · Hello John`);
    expect(asked[0].prompt).toContain('Lines worth checking');
    expect(asked[0].system).toMatch(/Bangla and English/);
    expect(data).toMatchObject({ status: 'OK', reason: null, retrying: false, canSummarise: true, meeting: { durationMin: 37 } });
    expect(data.summary.text).toMatch(/^We reviewed the home page\./);
    const quotes = data.summary.redFlags.map((f: { quote: string }) => f.quote);
    expect(quotes).toContain('Can I pay you on PayPal directly next time? My number is +• ••• ••• ••99');
    expect(quotes.join(' ')).not.toMatch(/Telegram/);
    expect(data.summary.redFlags[0]).toMatchObject({ type: 'Payment outside Fiverr', speaker: 'John Client', role: 'Client' });
    expect(data.summary.notFlagged).toEqual([{ time: '00:33', what: 'Stripe account for the website checkout — that is project work' }]);

    const ops = (await get(opsMember, 'main')).body.data;
    expect(ops.summary.resultId).toBe(data.summary.resultId);
    expect(ops.canSummarise).toBe(false);

    expect(await prisma.aiCall.count({ where: { projectId, feature: MEETING_SUMMARY } })).toBe(before + 1);
    const notes = await prisma.notification.findMany({ where: { type: NOTIFICATION_TYPE.MEETING_SUMMARY_READY, payload: { path: ['meetingId'], equals: meetings.main } }, select: { recipientId: true, payload: true } });
    const to = notes.map((n) => n.recipientId);
    expect(to).toEqual(expect.arrayContaining([salesA.id, salesLead.id, opsMember.id, opsLead.id]));
    expect(to).not.toContain(salesB.id);
    expect(notes[0].payload).toMatchObject({ projectId, meetingId: meetings.main, url: `/my-work?project=${projectId}&meetingSummary=${meetings.main}` });
    expect((notes[0].payload as { text: string }).text).toMatch(new RegExp(`^Meeting summary is ready · client-ms-${tag} · \\d{1,2} [A-Z][a-z]{2}$`));

    // The transcript is not stored, logged or put in ai_calls; the asker reads the result through /ai/results.
    const row = await latestRow('main');
    expect(row.text).not.toContain(SECRET_WORDS);
    expect(logged.join('\n')).not.toContain(SECRET_WORDS);
    const viaAi = await request(app).get(`/api/v1/ai/results/${row.id}`).set(auth(salesA.id));
    expect(viaAi.body.data.text).toMatch(/^We reviewed/);
  });

  it('Summarise again keeps the old summary while the new one is pending', async () => {
    const res = await post(salesA, 'main');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PENDING');
    expect(res.body.data.summary).not.toBeNull();
    await runAiJob((await latestRow('main')).id);
  });

  it('failure reasons: NOT_ZOOM, NO_TRANSCRIPT, TOO_SHORT, and model nonsense is FAILED; GET /ai/results never shows the reason', async () => {
    const notZoom = await startAndRun('notzoom');
    expect(notZoom).toMatchObject({ status: 'FAILED', reason: 'NOT_ZOOM', retrying: false, canSummarise: true, summary: null });

    zoom.fail = 'NO_TRANSCRIPT';
    expect(await startAndRun('notranscript')).toMatchObject({ status: 'FAILED', reason: 'NO_TRANSCRIPT' });

    zoom.fail = null;
    zoom.vtt = vttOf([['A', 'hi'], ['B', 'hello there']]);
    expect(await startAndRun('short')).toMatchObject({ status: 'FAILED', reason: 'TOO_SHORT' });
    expect(asked).toHaveLength(0);

    zoom.vtt = MEETING_VTT;
    reply = async () => ({ text: 'I cannot help with that.', tokensIn: 10, tokensOut: 5 });
    expect(await startAndRun('short')).toMatchObject({ status: 'FAILED', reason: 'FAILED' });

    const failed = await latestRow('short');
    expect(failed.text).toBe('{"reason":"FAILED"}');
    const viaAi = await request(app).get(`/api/v1/ai/results/${failed.id}`).set(auth(salesA.id));
    expect(viaAi.body.data.text).toBeNull();
  });

  it('AI busy: FAILED + AI_BUSY, queued again in a few minutes, at most 3 times', async () => {
    reply = async () => {
      throw new AiProviderError(429, 'busy');
    };
    const data = await startAndRun('busy');
    expect(data).toMatchObject({ status: 'FAILED', reason: 'AI_BUSY', retrying: true, canSummarise: false });
    expect(queued).toHaveLength(1);
    expect(queued[0].name).toBe(AI_RUN_QUEUE);
    expect(queued[0].options.startAfter).toBe(180);
    expect((await post(salesA, 'busy')).status).toBe(409);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const row = await latestRow('busy');
      expect((row.input as { attempt?: number }).attempt).toBe(attempt);
      await runAiJob(row.id);
    }
    expect(queued).toHaveLength(3);
    expect(await get(salesA, 'busy').then((r) => r.body.data)).toMatchObject({ status: 'FAILED', reason: 'AI_BUSY', retrying: false, canSummarise: true });
  });

  it('a long transcript goes in parts, then one combine call; each call is an ai_calls row', async () => {
    const turns: [string, string][] = [];
    for (let i = 0; turns.join(' ').length < PART_CHARS * 2.2; i++) turns.push([i % 2 ? 'John Client' : SALES_NAME, `Point ${i}: we talked about the design, the pages and the colours in some detail again. `.repeat(4)]);
    turns.push(['John Client', 'Can I pay you on PayPal directly next time? My number is +1 415 555 0199, add me on WhatsApp.']);
    zoom.vtt = vttOf(turns);
    reply = async (req) =>
      req.prompt.includes('Part summaries')
        ? { text: '{"summary": "One long design meeting. Pages and colours agreed."}', tokensIn: 300, tokensOut: 30 }
        : { text: GOOD, tokensIn: 4000, tokensOut: 200 };
    const before = await prisma.aiCall.count({ where: { projectId, feature: MEETING_SUMMARY } });
    const data = await startAndRun('long');
    expect(asked.length).toBeGreaterThanOrEqual(4);
    for (const a of asked) expect(a.prompt.length).toBeLessThan(PART_CHARS + 4000);
    expect(asked.filter((a) => a.prompt.includes('Part summaries'))).toHaveLength(1);
    expect(await prisma.aiCall.count({ where: { projectId, feature: MEETING_SUMMARY } })).toBe(before + asked.length);
    expect(data.summary.text).toBe('One long design meeting. Pages and colours agreed.');
    expect(data.summary.redFlags).toHaveLength(1);
  });
});
