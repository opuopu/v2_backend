import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-313 / ADR 0063 §9 item 3: the new order summary. Queued once per new order, reads only that order's data,
// shown on the Ops desk New orders rows only to the Lead, the backup today and the Managers above; no AI, no field.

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
import config from '../../src/config';
import { prisma } from '../../src/lib/prisma';
import { ORDER_SUMMARY, queueOrderSummaries } from '../../src/modules/Ai/features/orderSummary';
import type { AiProvider, AiRequest } from '../../src/modules/Ai/ai.provider';
import { setAiProviderForTests } from '../../src/modules/Ai/ai.provider';
import { AI_RUN_QUEUE, aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { dhakaDay } from '../../src/modules/Ticket/ticket.owner';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OS-${tag}-${name}`, fullName: name, email: `os-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const SECRET_EMAIL = `buyer-${tag}@client-secret.test`;
const OTHER_TEXT = `SECRET-B-${tag} mobile app`;
const SUMMARY = 'Wants: a landing page. Budget: $150. Missing: brand colours.';
const asked: AiRequest[] = [];
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return { text: SUMMARY, tokensIn: 500, tokensOut: 60 };
  },
};

let lead: U, backup: U, manager: U, member: U, otherHead: U, admin: U;
const units: string[] = [];
let team = '';
let otherTeam = '';
let sourceId = '';
const projects: Record<string, string> = {};
const orders: Record<string, string> = {};
let savedSettings: { key: string; value: unknown; updatedById: string | null }[] = [];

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
const makeOrder = async (name: string, teamId: string, kam: Record<string, string>) => {
  const projectKey = `client-${name}-${tag}|os_${tag}`.toLowerCase();
  const projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `OS-${tag}-${name}`, projectKey, sourceId, rowHash: 'h', profileName: `os_${tag}`, clientUserId: `client-${name}-${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), category: 'Web',
      },
      select: { id: true },
    })
  ).id;
  const orderKey = `OS-${tag}-${name}-1`.toUpperCase(); // ADR 0143: order keys are upper case
  const orderId = (
    await prisma.order.create({
      data: {
        projectId, orderKey, orderNumber: orderKey, kamStatus: 'WIP', deliveredByTeamId: teamId, opsStage: 'TODO', valueCents: BigInt(15000),
        instructionUrl: `https://docs.example.test/sheet-${name}-${tag}`, deadlineAt: new Date(Date.now() + 3 * 86_400_000),
      },
      select: { id: true },
    })
  ).id;
  await prisma.kamRow.create({
    data: { sourceId, sheetRow: Object.keys(orders).length + 2, orderKey, clientUserId: `client-${name}-${tag}`, profileName: `os_${tag}`, projectKey, values: kam, fingerprint: 'f', lastSeenAt: new Date() },
  });
  projects[name] = projectId;
  orders[name] = orderId;
};

const setSettings = async (enabled: boolean) => {
  for (const [key, value] of [[AI_ENABLED_KEY, enabled], [AI_CAP_KEY, 1000]] as const) {
    await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
};
const desk = (u: U) => request(app).get('/api/v1/work/ops-desk').set(auth(u.id));
type Row = { orderId: string; aiSummary?: { text: string | null; label: string; writing: boolean } | null };
const rowOf = (body: { data: { newOrders: Row[] } }, name: string) => body.data.newOrders.find((r) => r.orderId === orders[name]);
const summarise = (u: U, name: string, projectName = name) =>
  request(app).post('/api/v1/ai/runs').set(auth(u.id)).send({ feature: ORDER_SUMMARY, projectId: projects[projectName], input: { orderId: orders[name] } });

beforeAll(async () => {
  savedSettings = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({ key: r.key, value: r.value, updatedById: r.updatedById }));
  [lead, backup, manager, member, otherHead, admin] = await Promise.all([
    mk('Lead'), mk('Backup'), mk('Manager'), mk('Member'), mk('Otherhead'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const line = await unit('Ops line', 'SERVICE_LINE', await dept());
  team = await unit('Crafters', 'TEAM', line);
  otherTeam = await unit('Other ops', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: lead.id, unitId: team, position: 'HEAD' },
      { userId: backup.id, unitId: team },
      { userId: member.id, unitId: team },
      { userId: manager.id, unitId: line, position: 'MANAGER' },
      { userId: otherHead.id, unitId: otherTeam, position: 'HEAD' },
    ],
  });
  const today = dhakaDay(new Date());
  await prisma.leadBackup.create({ data: { teamId: team, leadId: lead.id, backupUserId: backup.id, awayFrom: today, awayTo: today, createdById: lead.id } });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `os ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  await makeOrder('A', team, { Requirement: `Build a landing page. Contact ${SECRET_EMAIL}, password: hunter2${tag}`, Budget: '150' });
  await makeOrder('B', team, { Requirement: OTHER_TEXT });
  setAiProviderForTests(spy);
});

beforeEach(async () => {
  asked.length = 0;
  queued.length = 0;
  aiRateLimitStore.clear();
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await setSettings(true);
});

afterAll(async () => {
  setAiProviderForTests(null);
  const userIds = [lead, backup, manager, member, otherHead, admin].map((u) => u.id);
  const ids = Object.values(projects);
  await prisma.aiResult.deleteMany({ where: { OR: [{ projectId: { in: ids } }, { userId: { in: userIds } }] } });
  await prisma.aiCall.deleteMany({ where: { OR: [{ projectId: { in: ids } }, { userId: { in: userIds } }] } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of savedSettings) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.leadBackup.deleteMany({ where: { teamId: team } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('new order summary', () => {
  it('is queued once per new order, and reads only that order', async () => {
    await queueOrderSummaries([orders.A]);
    await queueOrderSummaries([orders.A]);
    const rows = await prisma.aiResult.findMany({ where: { feature: ORDER_SUMMARY, projectId: projects.A } });
    expect(rows).toHaveLength(1);
    expect(queued.filter((q) => q.name === AI_RUN_QUEUE)).toHaveLength(1);

    await runAiJob(rows[0].id);
    expect(asked).toHaveLength(1);
    const text = asked[0].system + asked[0].prompt;
    expect(text).toContain('Build a landing page');
    expect(text).toContain('$150.00');
    expect(text).not.toContain(OTHER_TEXT);
    expect(text).not.toContain(SECRET_EMAIL);
    expect(text).not.toContain(`hunter2${tag}`);
    expect(text).not.toContain('docs.example.test');
    expect((await prisma.aiResult.findUniqueOrThrow({ where: { id: rows[0].id } })).status).toBe('OK');
  });

  it('is shown only to the Lead, the backup today and the Managers above', async () => {
    for (const u of [lead, backup, manager]) {
      const res = await desk(u);
      expect(res.status).toBe(200);
      expect(rowOf(res.body, 'A')?.aiSummary).toMatchObject({ text: SUMMARY, label: 'AI draft', writing: false });
      expect(rowOf(res.body, 'B')?.aiSummary).toBeNull();
    }
    const asAdmin = await desk(admin);
    expect(asAdmin.status).toBe(200);
    expect(rowOf(asAdmin.body, 'A')).toBeDefined();
    expect(rowOf(asAdmin.body, 'A')).not.toHaveProperty('aiSummary');
    expect((await desk(member)).status).toBe(403);
    const other = await desk(otherHead);
    expect(other.status).toBe(200);
    expect(rowOf(other.body, 'A')).toBeUndefined();
    expect(JSON.stringify(other.body)).not.toContain(SUMMARY);
  });

  it('Summarise by hand: the Lead and backup may, others and a mismatched project may not', async () => {
    expect((await summarise(lead, 'B')).status).toBe(202);
    expect((await summarise(backup, 'B')).status).toBe(202);
    expect((await summarise(member, 'B')).status).toBe(404);
    expect((await summarise(otherHead, 'B')).status).toBe(404);
    expect((await summarise(lead, 'B', 'A')).status).toBe(404);
    const res = await desk(lead);
    expect(rowOf(res.body, 'B')?.aiSummary).toMatchObject({ text: null, writing: true });
  });

  it('with no AI there is no field and nothing is queued', async () => {
    setAiProviderForTests(null);
    const ai = config.ai as { provider: string | null };
    const saved = ai.provider;
    ai.provider = null;
    try {
      const before = await prisma.aiResult.count({ where: { feature: ORDER_SUMMARY } });
      await prisma.aiResult.deleteMany({ where: { projectId: projects.B } });
      await queueOrderSummaries([orders.B]);
      expect(await prisma.aiResult.count({ where: { projectId: projects.B } })).toBe(0);
      expect(before).toBeGreaterThan(0);
      const res = await desk(lead);
      expect(res.status).toBe(200);
      expect(rowOf(res.body, 'A')).not.toHaveProperty('aiSummary');
    } finally {
      ai.provider = saved;
      setAiProviderForTests(spy);
    }
  });
});
