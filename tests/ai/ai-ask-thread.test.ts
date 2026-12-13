import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-314 / ADR 0063: Ask about this thread. Only the asked project's live items reach the prompt (capped, newest
// first, with ids); the answer keeps only ids of that project's live items; Viewers are refused; question max 500.

const queued = vi.hoisted(() => [] as { name: string; data: unknown }[]);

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
import { ASK_MAX_ITEMS, ASK_THREAD, NO_ANSWER } from '../../src/modules/Ai/features/askThread';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `ASK-${tag}-${name}`, fullName: name, email: `ask-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const asked: AiRequest[] = [];
let reply = '';
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return { text: reply, tokensIn: 100, tokensOut: 20 };
  },
};

let admin: U, viewer: U, outsider: U;
let sourceId = '';
let projectA = '', projectB = '';
let itemA = '', oldA = '', cancelledA = '', itemB = '';
const B_SECRET = `Project B secret plan ${tag}`;
const CANCELLED_TEXT = `cancelled note ${tag}`;
let saved: { key: string; value: unknown; updatedById: string | null }[] = [];

const mkProject = async (s: string) =>
  (
    await prisma.project.create({
      data: { orderNumber: `ASK-${tag}-${s}`, sourceId, rowHash: 'h', profileName: 'p', clientUserId: `Client ${tag}`, deliveredBy: 'x', status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
const mkItem = async (projectId: string, body: string, at: Date, over: Record<string, unknown> = {}) =>
  (await prisma.workItem.create({ data: { projectId, kind: 'QUICK_UPDATE', fromSide: 'OPERATION', body, createdById: admin.id, createdAt: at, ...over }, select: { id: true } })).id;

const ask = (u: U, question: string, projectId = projectA) =>
  request(app).post('/api/v1/ai/runs').set(auth(u.id)).send({ feature: ASK_THREAD, projectId, input: { question } });
const lastResultId = () => (queued.filter((q) => q.name === 'aiRun').pop()!.data as { resultId: string }).resultId;
const askAndRun = async (u: U, question = 'When is the homepage due?') => {
  const res = await ask(u, question);
  expect(res.status).toBe(202);
  const id = lastResultId();
  await runAiJob(id);
  return (await prisma.aiResult.findUniqueOrThrow({ where: { id }, select: { status: true, text: true } }));
};

beforeAll(async () => {
  saved = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({ key: r.key, value: r.value, updatedById: r.updatedById }));
  [admin, viewer, outsider] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }), mk('Outsider')]);
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ask ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  [projectA, projectB] = await Promise.all([mkProject('A'), mkProject('B')]);
  const base = Date.UTC(2026, 10, 1);
  // Older filler items in A, beyond the cap.
  await prisma.workItem.createMany({
    data: Array.from({ length: ASK_MAX_ITEMS + 5 }, (_, n) => ({ projectId: projectA, kind: 'QUICK_UPDATE' as const, fromSide: 'SALES' as const, body: `filler ${n}`, createdById: admin.id, createdAt: new Date(base + n * 1000) })),
  });
  oldA = await mkItem(projectA, `oldest ${tag}`, new Date(base - 60_000));
  itemA = await mkItem(projectA, 'The homepage is due on Friday.', new Date(base + 10_000_000));
  cancelledA = await mkItem(projectA, CANCELLED_TEXT, new Date(base + 10_000_001), { cancelledAt: new Date() });
  itemB = await mkItem(projectB, B_SECRET, new Date(base + 10_000_002));
  for (const [key, value] of [[AI_ENABLED_KEY, true], [AI_CAP_KEY, 1000]] as const) await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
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
  const ids = [admin, viewer, outsider].map((u) => u.id);
  await prisma.aiResult.deleteMany({ where: { userId: { in: ids } } });
  await prisma.aiCall.deleteMany({ where: { userId: { in: ids } } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of saved) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: [projectA, projectB] } } });
  await prisma.project.deleteMany({ where: { id: { in: [projectA, projectB] } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('askThread prompt', () => {
  it('holds only the asked project live items, newest first, capped, with ids', async () => {
    reply = `Friday [item ${itemA}].\nSources: ${itemA}`;
    await askAndRun(admin);
    expect(asked).toHaveLength(1);
    const p = asked[0].prompt;
    expect(p).toContain(`[item ${itemA}]`);
    expect(p).toContain('<<<DATA Question>>>');
    expect(p).toContain('When is the homepage due?');
    expect(p).not.toContain(itemB);
    expect(p).not.toContain(B_SECRET);
    expect(p).not.toContain(cancelledA);
    expect(p).not.toContain(CANCELLED_TEXT);
    expect(p).not.toContain(oldA); // the oldest item is past the cap
    expect((p.match(/\[item [0-9a-f-]{36}\]/g) ?? []).length).toBe(ASK_MAX_ITEMS);
    expect(p.indexOf(itemA)).toBeLessThan(p.indexOf('filler'));
  });
});

describe('askThread answer', () => {
  it('keeps ids of the project and drops foreign, cancelled and invented ids', async () => {
    const invented = randomUUID();
    reply = `Due Friday (${itemA}), see also ${itemB} and ${invented} and ${cancelledA}.\nSources: ${itemA}, ${itemB}, ${invented}, ${cancelledA}`;
    const r = await askAndRun(admin);
    expect(r.status).toBe('OK');
    expect(r.text).toContain(itemA);
    for (const bad of [itemB, invented, cancelledA]) expect(r.text).not.toContain(bad);
    expect(r.text!.trim().split('\n').pop()).toBe(`Sources: ${itemA}`);
  });

  it('says the thread has no answer when no real id is left', async () => {
    reply = `It is due Monday.\nSources: ${randomUUID()}, ${itemB}`;
    const r = await askAndRun(admin);
    expect(r.text).toBe(`${NO_ANSWER}\nSources: none`);
    reply = `${NO_ANSWER}\nSources: none`;
    expect((await askAndRun(admin)).text).toBe(`${NO_ANSWER}\nSources: none`);
  });
});

describe('askThread access and input', () => {
  it('refuses a Viewer', async () => {
    const res = await ask(viewer, 'What is due?');
    expect(res.status).toBe(403);
    expect(queued).toHaveLength(0);
  });

  it('hides a project the caller cannot see', async () => {
    const res = await ask(outsider, 'What is due?');
    expect(res.status).toBe(404);
    expect(queued).toHaveLength(0);
  });

  it('takes a question up to 500 characters and refuses longer or empty ones', async () => {
    expect((await ask(admin, 'x'.repeat(501))).status).toBe(400);
    expect((await ask(admin, '   ')).status).toBe(400);
    reply = `Friday.\nSources: ${itemA}`;
    const res = await ask(admin, 'x'.repeat(500));
    expect(res.status).toBe(202);
  });

  it('refuses in the worker a run whose asker became a Viewer', async () => {
    const tmp = await mk('Turncoat', { systemRole: 'SUPER_ADMIN' });
    try {
      const res = await ask(tmp, 'What is due?');
      expect(res.status).toBe(202);
      await prisma.user.update({ where: { id: tmp.id }, data: { systemRole: 'VIEWER' } });
      const id = lastResultId();
      await runAiJob(id);
      expect(asked).toHaveLength(0);
      expect((await prisma.aiResult.findUniqueOrThrow({ where: { id } })).status).toBe('FAILED');
    } finally {
      await prisma.aiResult.deleteMany({ where: { userId: tmp.id } });
      await prisma.aiCall.deleteMany({ where: { userId: tmp.id } });
      await prisma.user.delete({ where: { id: tmp.id } });
    }
  });
});

describe('T-338 · a message held for QC is never AI context', () => {
  it('leaves PENDING and FAILED items out of the prompt and out of the sources', async () => {
    const at = new Date(Date.UTC(2026, 10, 1) + 20_000_000);
    const pending = await mkItem(projectA, `HELD PENDING ${tag}`, at, { kind: 'WORK_UPDATE', updateType: 'DRAFT', status: null, qcState: 'PENDING' });
    const failed = await mkItem(projectA, `HELD FAILED ${tag}`, at, { kind: 'WORK_UPDATE', updateType: 'DELIVERY', status: null, qcState: 'FAILED', qcNote: `NOTE ${tag}` });
    const passed = await mkItem(projectA, `HELD PASSED ${tag}`, at, { kind: 'WORK_UPDATE', updateType: 'DRAFT', status: 'NEW', qcState: 'PASSED' });
    try {
      reply = `See ${pending} and ${failed}.\nSources: ${pending}, ${failed}, ${passed}`;
      const r = await askAndRun(admin);
      const p = asked[asked.length - 1].prompt;
      for (const bad of [pending, failed, `HELD PENDING ${tag}`, `HELD FAILED ${tag}`, `NOTE ${tag}`]) expect(p).not.toContain(bad);
      expect(p).toContain(`HELD PASSED ${tag}`);
      for (const bad of [pending, failed]) expect(r.text ?? '').not.toContain(bad);
    } finally {
      await prisma.workItem.deleteMany({ where: { id: { in: [pending, failed, passed] } } });
    }
  });
});
