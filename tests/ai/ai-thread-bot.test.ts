import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0078: the thread bot's quick questions. Each task has its own prompt with the Facts (order, open tickets,
// issues, meeting summaries) and the thread without item ids; other projects never reach it; Viewers are refused.

const queued = vi.hoisted(() => [] as { name: string; data: unknown }[]);

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (n: string, d: unknown) => {
    queued.push({ name: n, data: d });
    return (await import('../helpers/fanoutInline')).enqueueInline(n, d);
  },
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import type { AiProvider, AiRequest } from '../../src/modules/Ai/ai.provider';
import { setAiProviderForTests } from '../../src/modules/Ai/ai.provider';
import { aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { THREAD_BOT } from '../../src/modules/Ai/features/threadBot';
import { MEETING_RECORDING } from '../../src/modules/Ai/features/meetingRecording';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `BOT-${tag}-${name}`, fullName: name, email: `bot-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const asked: AiRequest[] = [];
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return { text: 'Draft text', tokensIn: 100, tokensOut: 20 };
  },
};

let admin: U, viewer: U;
let sourceId = '',
  projectA = '',
  projectB = '',
  itemA = '',
  meetingId = '';
const B_SECRET = `Project B secret ${tag}`;
let saved: { key: string; value: unknown; updatedById: string | null }[] = [];

const mkProject = async (s: string) =>
  (
    await prisma.project.create({
      data: {
        orderNumber: `BOT-${tag}-${s}`,
        sourceId,
        rowHash: 'h',
        profileName: 'p',
        clientUserId: `Client ${tag}`,
        deliveredBy: 'x',
        status: 'WIP',
        orderDate: new Date('2026-11-01'),
        lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;

const run = (u: U, input: unknown, projectId = projectA) =>
  request(app).post('/api/v1/ai/runs').set(auth(u.id)).send({ feature: THREAD_BOT, projectId, input });
const runTask = async (task: string, side = 'OPERATION') => {
  const res = await run(admin, { task, side });
  expect(res.status).toBe(202);
  const id = (queued.filter((q) => q.name === 'aiRun').pop()!.data as { resultId: string }).resultId;
  await runAiJob(id);
  return prisma.aiResult.findUniqueOrThrow({ where: { id }, select: { status: true, text: true } });
};

beforeAll(async () => {
  saved = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({
    key: r.key,
    value: r.value,
    updatedById: r.updatedById,
  }));
  [admin, viewer] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' })]);
  sourceId = (
    await prisma.sheetSource.create({
      data: {
        month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)),
        spreadsheetId: 'x',
        tabName: `bot ${tag}`,
        createdById: admin.id,
      },
      select: { id: true },
    })
  ).id;
  [projectA, projectB] = await Promise.all([mkProject('A'), mkProject('B')]);
  itemA = (
    await prisma.workItem.create({
      data: { projectId: projectA, kind: 'QUICK_UPDATE', fromSide: 'SALES', body: 'Client wants a blue header.', createdById: admin.id },
      select: { id: true },
    })
  ).id;
  await prisma.workItem.create({ data: { projectId: projectB, kind: 'QUICK_UPDATE', fromSide: 'SALES', body: B_SECRET, createdById: admin.id } });
  await prisma.ticket.create({
    data: { projectId: projectA, type: 'CLIENT_WANTS_UPDATE', ownerSide: 'OPERATION', openedAt: new Date(Date.now() - 5 * 3_600_000) },
  });
  meetingId = (
    await prisma.updateMeeting.create({
      data: { projectId: projectA, scheduledAt: new Date('2026-11-20T10:00:00Z'), createdById: admin.id } as never,
      select: { id: true },
    })
  ).id;
  await prisma.aiResult.create({
    data: {
      userId: admin.id,
      projectId: projectA,
      feature: MEETING_RECORDING,
      status: 'OK',
      input: { meetingId },
      text: JSON.stringify({ transcript: 't', summary: [`Agreed launch on Monday ${tag}`], actionItems: ['Send logo files'] }),
    },
  });
  for (const [key, value] of [
    [AI_ENABLED_KEY, true],
    [AI_CAP_KEY, 1000],
  ] as const)
    await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  setAiProviderForTests(spy);
  invalidateOrgTree();
});

beforeEach(async () => {
  asked.length = 0;
  queued.length = 0;
  aiRateLimitStore.clear();
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
});

afterAll(async () => {
  setAiProviderForTests(null);
  const ids = [admin, viewer].map((u) => u.id);
  await prisma.aiResult.deleteMany({ where: { userId: { in: ids } } });
  await prisma.aiCall.deleteMany({ where: { userId: { in: ids } } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of saved) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: [projectA, projectB] } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: [projectA, projectB] } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: [projectA, projectB] } } });
  await prisma.project.deleteMany({ where: { id: { in: [projectA, projectB] } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('threadBot prompt', () => {
  it('holds the facts, the open ticket, the meeting summary and the thread, without item ids or other projects', async () => {
    const r = await runTask('SUMMARY');
    expect(r.status).toBe('OK');
    expect(r.text).toBe('Draft text');
    const p = asked[0].prompt;
    expect(p).toContain('<<<DATA Facts>>>');
    expect(p).toContain('Client wants an update');
    expect(p).toContain(`Agreed launch on Monday ${tag}`);
    expect(p).toContain('Send logo files');
    expect(p).toContain('Client wants a blue header.');
    expect(p).not.toContain(itemA);
    expect(p).not.toContain(B_SECRET);
  });

  it('uses a different task for each quick question and the side for the next update', async () => {
    await runTask('HANDOVER');
    await runTask('DEADLINE_RISK');
    await runTask('NEXT_UPDATE', 'SALES');
    expect(asked[0].prompt).toContain('handover note');
    expect(asked[1].prompt).toContain('Risk: Low');
    expect(asked[2].prompt).toContain('Operation team');
  });
});

describe('threadBot access and input', () => {
  it('refuses a Viewer and an unknown task', async () => {
    expect((await run(viewer, { task: 'SUMMARY' })).status).toBe(403);
    expect((await run(admin, { task: 'HACK' })).status).toBe(400);
    expect(queued).toHaveLength(0);
  });
});
