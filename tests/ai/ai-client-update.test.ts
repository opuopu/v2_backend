import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-310 / ADR 0063: the AI client update draft and Mark client updated. Sales of the profile only (holder, or the
// Sales Lead); the safe line without a model call when the last daily log is older than 48 h; sources only from the
// asked project; a date or price the model adds is flagged; Shorter re-runs from the previous result; Mark client
// updated closes the Client update due ticket, restarts its timer and is audited.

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
import { DATE_REMOVED, PRICE_REMOVED, SAFE_LINE, checkFacts } from '../../src/modules/Ai/features/clientUpdate';
import type { AiProvider, AiRequest } from '../../src/modules/Ai/ai.provider';
import { setAiProviderForTests } from '../../src/modules/Ai/ai.provider';
import { aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { runSystemTickets } from '../../src/modules/Ticket/ticket.system';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `CU-${tag}-${name}`, fullName: name, email: `cu-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const HOUR = 3600_000;
const SLA = { 'sla.clientUpdateDue.reminderHours': 48, 'sla.clientUpdateDue.escalation1Hours': 72 } as const;
const OTHER_SECRET = `OTHERPROJECT-${tag}`;

let reply = '';
const asked: AiRequest[] = [];
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return { text: reply, tokensIn: 100, tokensOut: 40 };
  },
};

let nadia: U, sami: U, lina: U, rakib: U, viewer: U, admin: U;
const units: string[] = [];
const holdShifts: string[] = [];
const projects: string[] = [];
let profile = '';
let sourceId = '';
let A = { projectId: '', orderId: '' };
let B = { projectId: '', orderId: '' };
let C = { projectId: '', orderId: '' };
let logA = '';
let ticketA = '';
let savedSettings: { key: string; value: unknown }[] = [];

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
let crafters = '';

const project = async (name: string) => {
  const id = (
    await prisma.project.create({
      data: {
        orderNumber: `CU-${tag}-${name}`, sourceId, rowHash: 'h', profileName: `cu_${tag}`, profileId: profile, clientUserId: `${name} ${tag}`, name: `${name} ${tag}`,
        deliveredBy: 'x', teamId: crafters, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  projects.push(id);
  const orderId = (
    await prisma.order.create({
      data: { projectId: id, orderKey: `CU-${tag}-${name}-1`, orderNumber: `${name}-1`, kamStatus: 'WIP', deliveredByTeamId: crafters, assigneeId: rakib.id, opsStage: 'IN_PROGRESS' },
      select: { id: true },
    })
  ).id;
  await prisma.project.update({ where: { id }, data: { currentOrderId: orderId } });
  return { projectId: id, orderId };
};
const log = (p: { projectId: string; orderId: string }, body: string, at: Date) =>
  prisma.workItem.create({ data: { projectId: p.projectId, orderId: p.orderId, kind: 'DAILY_LOG', fromSide: 'OPERATION', body, status: 'NEW', progress: 60, createdById: rakib.id, createdAt: at }, select: { id: true } });

const run = (u: U, projectId: string, input: Record<string, unknown> = {}) =>
  request(app).post('/api/v1/ai/runs').set(auth(u.id)).send({ feature: 'clientUpdate', projectId, input });
const lastQueued = (): string => (queued.filter((q) => q.name === 'aiRun').pop()!.data as { resultId: string }).resultId;
const result = (u: U, id: string) => request(app).get(`/api/v1/ai/results/${id}`).set(auth(u.id));
const mark = (u: U, projectId: string) => request(app).post(`/api/v1/work/projects/${projectId}/client-updated`).set(auth(u.id)).send({});

beforeAll(async () => {
  [nadia, sami, lina, rakib, viewer, admin] = await Promise.all([mk('Nadia'), mk('Sami'), mk('Lina'), mk('Rakib'), mk('Viewer', { systemRole: 'VIEWER' }), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  crafters = await unit('Code Crafters', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  const salesTeam = await unit('Sales Team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: nadia.id, unitId: salesTeam },
      { userId: sami.id, unitId: salesTeam },
      { userId: lina.id, unitId: salesTeam, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profile = (await prisma.profile.create({ data: { name: `cu_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `cu ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  A = await project('Alpha');
  B = await project('Beta');
  C = await project('Gamma');
  logA = (await log(A, 'Homepage layout done, checkout next. Client approved the $150 extra on Dec 3.', new Date(Date.now() - 2 * HOUR))).id;
  await log(B, `Secret note ${OTHER_SECRET}, $999 on Jan 9.`, new Date(Date.now() - HOUR));
  await log(C, 'Old log from three days ago.', new Date(Date.now() - 72 * HOUR));
  ticketA = (
    await prisma.ticket.create({
      data: { projectId: A.projectId, orderId: A.orderId, type: 'CLIENT_UPDATE_DUE', ownerSide: 'SALES', profileId: profile, openedAt: new Date(Date.now() - HOUR) },
      select: { id: true },
    })
  ).id;
  savedSettings = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY, ...Object.keys(SLA)] } } })).map((r) => ({ key: r.key, value: r.value }));
  for (const [key, value] of [[AI_ENABLED_KEY, true], [AI_CAP_KEY, 1000], ...Object.entries(SLA)] as [string, unknown][])
    await prisma.appSetting.upsert({ where: { key }, create: { key, value: value as never }, update: { value: value as never } });
  setAiProviderForTests(spy);
});

beforeEach(async () => {
  asked.length = 0;
  queued.length = 0;
  aiRateLimitStore.clear();
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
});

afterAll(async () => {
  setAiProviderForTests(null);
  const ids = [nadia, sami, lina, rakib, viewer, admin].map((u) => u.id);
  await prisma.aiResult.deleteMany({ where: { userId: { in: ids } } });
  await prisma.aiCall.deleteMany({ where: { userId: { in: ids } } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY, ...Object.keys(SLA)] } } });
  for (const s of savedSettings) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never } });
  await dropHolds(prisma, [nadia.id], holdShifts);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: { in: projects } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ticketIds, ...projects] } }, { actorId: { in: ids } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: projects } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('access', () => {
  it('lets the holder and the Sales Lead ask; refuses Ops, a Viewer and a Sales member without the hold', async () => {
    reply = 'Homepage layout is done and checkout is next.';
    expect((await run(nadia, A.projectId)).status).toBe(202);
    expect((await run(lina, A.projectId)).status).toBe(202);
    expect((await run(rakib, A.projectId)).status).toBe(404);
    // T-334 / ADR 0071 §6: a Sales member of the team who does not hold the profile is told who holds it (403).
    const unheld = await run(sami, A.projectId);
    expect(unheld.status).toBe(403);
    expect(unheld.body.code).toBe('PROFILE_NOT_HELD');
    expect([403, 404]).toContain((await run(viewer, A.projectId)).status); // a Viewer may not write at all
    for (const u of [rakib, viewer, sami]) expect((await mark(u, A.projectId)).status).toBe(403);
  });
});

describe('the draft', () => {
  let firstId = '';

  it('reads only this project, returns its sources and flags a date or price the model added', async () => {
    reply = 'Homepage layout is done and checkout is next. The $150 extra from Dec 3 is in. We will deliver by Friday for $500.\nSources: ticket:00000000-0000-0000-0000-000000000000';
    expect((await run(nadia, A.projectId)).status).toBe(202);
    firstId = lastQueued();
    await runAiJob(firstId);
    expect(asked).toHaveLength(1);
    expect(asked[0].prompt).toContain('Homepage layout done');
    expect(asked[0].prompt).not.toContain(OTHER_SECRET);
    expect(asked[0].system).toMatch(/never promise or mention any date/i);

    const res = await result(nadia, firstId);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.status).toBe('OK');
    expect(d.label).toBe('AI draft');
    expect(d.text).toContain('$150');
    expect(d.text).toContain('Dec 3');
    expect(d.text).toContain(`by ${DATE_REMOVED} for ${PRICE_REMOVED}`);
    expect(d.text).not.toMatch(/Friday|\$500|Sources:/);
    expect(d.flagged).toEqual({ dates: 1, prices: 1, features: 0 });
    expect(d.source).toEqual({ label: expect.any(String), at: expect.any(String) });
    const ids = (d.sources as { id: string; kind: string; label: string }[]).map((s) => s.id);
    expect(ids).toContain(logA);
    expect(ids).toContain(ticketA);
    expect(ids).not.toContain('00000000-0000-0000-0000-000000000000');
    const inProject = await prisma.workItem.count({ where: { id: { in: ids }, projectId: A.projectId } });
    const tickets = await prisma.ticket.count({ where: { id: { in: ids }, projectId: A.projectId } });
    expect(inProject + tickets).toBe(ids.length);
    expect(d.sources.find((s: { id: string }) => s.id === ticketA).label).toBe('Open ticket · Client update due');
  });

  it('Shorter re-runs from the previous result only', async () => {
    reply = 'Homepage is done and checkout is next, ready Monday.';
    expect((await run(nadia, A.projectId, { shorterOf: firstId })).status).toBe(202);
    const id = lastQueued();
    await runAiJob(id);
    expect(asked).toHaveLength(1);
    expect(asked[0].prompt).toContain('<<<DATA Draft>>>');
    expect(asked[0].prompt).toContain('Homepage layout is done');
    expect(asked[0].prompt).not.toContain('Daily log');
    const d = (await result(nadia, id)).body.data;
    expect(d.text).toBe(`Homepage is done and checkout is next, ready ${DATE_REMOVED}.`);
    const first = (await result(nadia, firstId)).body.data;
    expect(d.sources).toEqual(first.sources);

    // Someone else's result cannot be shortened.
    expect((await run(lina, A.projectId, { shorterOf: firstId })).status).toBe(202);
    const other = lastQueued();
    await runAiJob(other);
    expect((await result(lina, other)).body.data.status).toBe('FAILED');
  });

  it('gives the safe line without calling the model when the last daily log is older than 48 h', async () => {
    const calls = await prisma.aiCall.count({ where: { userId: nadia.id } });
    expect((await run(nadia, C.projectId)).status).toBe(202);
    const id = lastQueued();
    await runAiJob(id);
    expect(asked).toHaveLength(0);
    expect(await prisma.aiCall.count({ where: { userId: nadia.id } })).toBe(calls);
    const d = (await result(nadia, id)).body.data;
    expect(d).toMatchObject({ status: 'OK', text: SAFE_LINE, safeLine: true, sources: [] });
  });

  it('checkFacts keeps dates and amounts from the sources and flags the rest', () => {
    const out = checkFacts('Ready on 5 December, $20 paid; next payment 30 USD by 6pm.', 'Daily log, 2026-12-05: client paid $20.');
    expect(out.text).toBe(`Ready on 5 December, $20 paid; next payment ${PRICE_REMOVED} by ${DATE_REMOVED}.`);
    expect(out).toMatchObject({ dates: 1, prices: 1 });
  });
});

describe('Mark client updated', () => {
  it('closes Client update due, writes the log line and an audit row, and restarts the 48 h timer', async () => {
    const before = Date.now();
    const res = await mark(nadia, A.projectId);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ projectId: A.projectId, closedTickets: 1 });

    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketA }, select: { status: true, closedById: true } });
    expect(t).toEqual({ status: 'CLOSED', closedById: nadia.id });
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: A.projectId, type: 'CLIENT_UPDATED' }, select: { actorId: true, orderId: true, createdAt: true } });
    expect(ev).toMatchObject({ actorId: nadia.id, orderId: A.orderId });
    const audit = await prisma.auditLog.findFirst({ where: { entity: 'PROJECT', entityId: A.projectId, action: 'CLIENT_UPDATED', actorId: nadia.id } });
    expect(audit).toBeTruthy();

    // The timer counts from the mark: nothing at 47 h, a new ticket after 48 h.
    const since = new Date(before - 10 * HOUR);
    await runSystemTickets(new Date(ev.createdAt.getTime() + 47 * HOUR), { projectIds: [A.projectId], since });
    expect(await prisma.ticket.count({ where: { orderId: A.orderId, type: 'CLIENT_UPDATE_DUE', status: 'OPEN' } })).toBe(0);
    await runSystemTickets(new Date(ev.createdAt.getTime() + 49 * HOUR), { projectIds: [A.projectId], since });
    expect(await prisma.ticket.count({ where: { orderId: A.orderId, type: 'CLIENT_UPDATE_DUE', status: 'OPEN' } })).toBe(1);
  });

  it('lets the Sales Lead mark it too', async () => {
    expect((await mark(lina, A.projectId)).status).toBe(200);
  });
});
