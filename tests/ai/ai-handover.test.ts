import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-312 / ADR 0063: the AI handover note at Start shift and Take over. Only the profiles being taken reach the
// prompt, never another team's data, it runs as the job, and with AI off or capped the plain count stays.

const queued = vi.hoisted(() => [] as { name: string; data: any }[]);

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
  enqueueWithData: async (name: string, data: unknown) => {
    queued.push({ name, data });
  },
}));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import config from '../../src/config';
import { prisma } from '../../src/lib/prisma';
import type { AiProvider, AiRequest } from '../../src/modules/Ai/ai.provider';
import { setAiProviderForTests } from '../../src/modules/Ai/ai.provider';
import { AI_RUN_QUEUE, aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { HANDOVER_FEATURE } from '../../src/modules/Ai/features/handoverNote';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HN-${tag}-${name}`, fullName: `${name} ${tag}`, email: `hn-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

const asked: AiRequest[] = [];
const fake: AiProvider = {
  name: 'fake',
  async generate(req) {
    asked.push(req);
    return { text: 'cake: 1 ticket, 1 meeting.', tokensIn: 100, tokensOut: 20 };
  },
};

let rahat: U, mitu: U, ops: U, opener: U;
const units: string[] = [];
const prof: Record<string, string> = {};
const proj: Record<string, string> = {};
let shiftId = '';
let saved: { key: string; value: unknown; updatedById: string | null }[] = [];

const setAi = async (enabled: boolean, cap: number) => {
  for (const [key, value] of [[AI_ENABLED_KEY, enabled], [AI_CAP_KEY, cap]] as const) {
    await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
};
const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const start = (as: U, profileIds: string[]) => request(app).post('/api/v1/shifts/session').set(auth(as.id)).send({ shiftId, profileIds });
const end = (as: U) => request(app).post('/api/v1/shifts/session/end').set(auth(as.id)).send({});
const aiJobs = () => queued.filter((q) => q.name === AI_RUN_QUEUE);

beforeAll(async () => {
  saved = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({ key: r.key, value: r.value, updatedById: r.updatedById }));
  [rahat, mitu, ops, opener] = await Promise.all(['Rahat', 'Mitu', 'Ops', 'Opener'].map(mk));
  const line = await unit(`HN sales ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit(`HN A ${tag}`, 'TEAM', line);
  const teamB = await unit(`HN B ${tag}`, 'TEAM', line);
  const opsTeam = await unit(`HN ops ${tag}`, 'TEAM', await unit(`HN ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION')));
  await prisma.membership.createMany({
    data: [
      { userId: rahat.id, unitId: teamA },
      { userId: mitu.id, unitId: teamA },
      { userId: opener.id, unitId: teamB },
      { userId: ops.id, unitId: opsTeam },
    ],
  });
  for (const [n, team] of [['cake', teamA], ['oreo', teamA], ['other', teamB]] as const) {
    prof[n] = (await prisma.profile.create({ data: { name: `hn_${tag}_${n}`, salesTeamId: team }, select: { id: true } })).id;
    proj[n] = (
      await prisma.project.create({
        data: { profileId: prof[n], profileName: `hn_${tag}_${n}`, clientUserId: `Client${n.toUpperCase()}${tag}`, status: 'WIP', rowHash: 'x', lastSyncedAt: new Date(), workOpen: true },
        select: { id: true },
      })
    ).id;
    await prisma.ticket.create({ data: { projectId: proj[n], type: 'REQUEST_INFO', ownerSide: 'SALES', profileId: prof[n] } });
    await prisma.workItem.create({ data: { projectId: proj[n], kind: 'WORK_UPDATE', fromSide: 'OPERATION', status: 'NEW', body: `Ask ${n} secret-${n}-${tag}`, createdById: ops.id } });
    await prisma.updateMeeting.create({ data: { projectId: proj[n], scheduledAt: new Date(Date.now() + 2 * 3600_000), note: `Meet ${n} ${tag}`, createdById: ops.id } });
  }
  await prisma.ticket.create({ data: { projectId: proj.cake, type: 'CLIENT_UPDATE_DUE', ownerSide: 'SALES', profileId: prof.cake } });
  shiftId = (await prisma.shift.create({ data: { name: `HN ${tag}`, startTime: '18:00', endTime: '02:00' }, select: { id: true } })).id;
  setAiProviderForTests(fake);
  invalidateOrgTree();
});

beforeEach(async () => {
  queued.length = 0;
  asked.length = 0;
  aiRateLimitStore.clear();
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  for (const u of [rahat, mitu]) await end(u);
  await setAi(true, 1000);
});

afterAll(async () => {
  setAiProviderForTests(null);
  const userIds = [rahat, mitu, ops, opener].map((u) => u.id);
  const projectIds = Object.values(proj);
  await prisma.aiResult.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.aiCall.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of saved) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `hn_${tag}_` } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('handover note (T-312)', () => {
  it('Start shift queues the note as a job; the prompt has only the taken profile, labelled AI draft', async () => {
    const res = await start(rahat, [prof.cake]);
    expect(res.status).toBe(201);
    const note = res.body.data.handoverNote;
    expect(note).toMatchObject({ status: 'PENDING', label: 'AI draft' });
    expect(asked).toHaveLength(0); // nothing called inside the request
    expect(aiJobs()).toEqual([{ name: AI_RUN_QUEUE, data: { resultId: note.resultId } }]);

    await runAiJob(note.resultId);
    expect(asked).toHaveLength(1);
    const prompt = asked[0].prompt;
    expect(prompt).toContain(`hn_${tag}_cake`);
    expect(prompt).toContain(`ClientCAKE${tag}`);
    expect(prompt).toContain('Request info');
    expect(prompt).toContain('Client update due');
    expect(prompt).toContain(`Meet cake ${tag}`);
    // The team's other profile (not taken) and another team's profile stay out.
    for (const n of ['oreo', 'other']) {
      expect(prompt).not.toContain(`hn_${tag}_${n}`);
      expect(prompt).not.toContain(`Client${n.toUpperCase()}${tag}`);
      expect(prompt).not.toContain(`secret-${n}-${tag}`);
      expect(prompt).not.toContain(`Meet ${n} ${tag}`);
    }
    const got = await request(app).get(`/api/v1/ai/results/${note.resultId}`).set(auth(rahat.id));
    expect(got.body.data).toMatchObject({ feature: HANDOVER_FEATURE, status: 'OK', label: 'AI draft', text: 'cake: 1 ticket, 1 meeting.' });
  });

  it('Take over writes the note for the taken profile only', async () => {
    expect((await start(rahat, [prof.cake])).status).toBe(201);
    expect((await start(mitu, [prof.oreo])).status).toBe(201);
    queued.length = 0;
    const res = await request(app).post(`/api/v1/shifts/holds/${prof.cake}/take-over`).set(auth(mitu.id)).send({});
    expect(res.status).toBe(200);
    const note = res.body.data.handoverNote;
    expect(note?.resultId).toBeTruthy();
    const row = await prisma.aiResult.findUniqueOrThrow({ where: { id: note.resultId } });
    expect(row.input).toEqual({ profileIds: [prof.cake] });
    await runAiJob(note.resultId);
    expect(asked[0].prompt).toContain(`hn_${tag}_cake`);
    expect(asked[0].prompt).not.toContain(`hn_${tag}_oreo`);
  });

  it('a direct run for profiles the person does not hold (another team) sends nothing', async () => {
    expect((await start(rahat, [prof.cake])).status).toBe(201);
    const res = await request(app).post('/api/v1/ai/runs').set(auth(rahat.id)).send({ feature: HANDOVER_FEATURE, input: { profileIds: [prof.other, prof.oreo] } });
    expect(res.status).toBe(202);
    await runAiJob(res.body.data.resultId);
    expect(asked).toHaveLength(0);
    expect((await prisma.aiResult.findUniqueOrThrow({ where: { id: res.body.data.resultId } })).status).toBe('FAILED');
  });

  it('with AI off the count stays and nothing is queued', async () => {
    await setAi(false, 1000);
    // ADR 0102 §8: before the shift a plain member learns nothing about profiles they do not hold.
    const page = await request(app).get('/api/v1/shifts/session/start').set(auth(rahat.id));
    expect(page.body.data.handover.text).toBe('Nothing open on these profiles.');
    const res = await start(rahat, [prof.cake]);
    expect(res.status).toBe(201);
    expect(res.body.data.handoverText).toMatch(/open requests? · \d+ meetings? \d/);
    expect(res.body.data.handoverNote).toBeNull();
    expect(aiJobs()).toHaveLength(0);
  });

  it('when capped or not set up the count stays and nothing is queued', async () => {
    await setAi(true, 0);
    const capped = await start(rahat, [prof.cake]);
    expect(capped.status).toBe(201);
    expect(capped.body.data.handoverNote).toBeNull();
    await end(rahat);
    await setAi(true, 1000);
    setAiProviderForTests(null);
    const savedProvider = config.ai.provider;
    config.ai.provider = 'gemini'; // no key: not set up
    try {
      const res = await start(rahat, [prof.cake]);
      expect(res.status).toBe(201);
      expect(res.body.data.handoverNote).toBeNull();
    } finally {
      config.ai.provider = savedProvider;
      setAiProviderForTests(fake);
    }
    expect(aiJobs()).toHaveLength(0);
    expect(asked).toHaveLength(0);
  });
});
