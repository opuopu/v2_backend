import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-315 / ADR 0063 §9 item 5: the delivery proof check. Upload rules (type, size, project scope, Sales only), the
// result shape, no status change, and no image bytes or prompt in logs or ai_calls. No network: S3 and AI are fakes.

const state = vi.hoisted(() => ({ stored: new Map<string, { bytes: Buffer; contentType: string }>(), presigned: [] as string[] }));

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
  presignUpload: async (key: string) => {
    state.presigned.push(key);
    return `https://s3.test/put/${key}`;
  },
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async (key: string) => {
    const f = state.stored.get(key);
    return f ? { size: f.bytes.length, contentType: f.contentType } : null;
  },
  getObjectBytes: async (key: string) => state.stored.get(key) ?? null,
  copyObject: async () => undefined,
  putObject: async () => undefined,
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { DELIVERY_PROOF, PROOF_MAX_BYTES, parseProofResult } from '../../src/modules/Ai/features/deliveryProof';
import type { AiProvider, AiRequest } from '../../src/modules/Ai/ai.provider';
import { setAiProviderForTests } from '../../src/modules/Ai/ai.provider';
import { aiRateLimitStore, runAiJob } from '../../src/modules/Ai/ai.service';
import { AI_CAP_KEY, AI_ENABLED_KEY } from '../../src/modules/Ai/ai.settings';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `DP-${tag}-${name}`, fullName: name, email: `dp-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

// A real PNG header followed by a marker, so a leak of the image bytes is easy to find.
const MARKER = `IMGBYTES-${tag}`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(MARKER)]);
const PNG_B64 = PNG.toString('base64');
let reply = '{"delivered":"yes","orderIdMatches":true,"profileNameMatches":false,"note":"Shows Delivered."}';
const asked: AiRequest[] = [];
const spy: AiProvider = {
  name: 'spy',
  async generate(req) {
    asked.push(req);
    return { text: reply, tokensIn: 300, tokensOut: 40 };
  },
};

let seller: U, otherSeller: U, opsMember: U, viewer: U, admin: U;
const units: string[] = [];
let profileId = '';
let projectId = '';
let otherProjectId = '';
let orderId = '';
let sourceId = '';
const holdShifts: string[] = [];
let savedSettings: { key: string; value: unknown; updatedById: string | null }[] = [];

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
const mkProject = async (name: string, teamId: string, profile: string | null) =>
  (
    await prisma.project.create({
      data: {
        orderNumber: `DP-${tag}-${name}`, projectKey: `client-${name}-${tag}|dp_${tag}`.toLowerCase(), sourceId, rowHash: 'h', profileName: `dp_${tag}`,
        profileId: profile, clientUserId: `client-${name}-${tag}`, name: `${name} ${tag}`, deliveredBy: 'x', teamId, status: 'WIP',
        orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;

const upload = (u: U, body: Record<string, unknown>) => request(app).post('/api/v1/ai/delivery-proof/upload-url').set(auth(u.id)).send(body);
const check = (u: U, key: string, project = projectId, order = orderId) =>
  request(app).post('/api/v1/ai/runs').set(auth(u.id)).send({ feature: DELIVERY_PROOF, projectId: project, input: { orderId: order, key } });
const uploadAndStore = async (u: U = seller) => {
  const res = await upload(u, { projectId, contentType: 'image/png', size: PNG.length });
  expect(res.status).toBe(200);
  state.stored.set(res.body.data.key, { bytes: PNG, contentType: 'image/png' });
  return res.body.data.key as string;
};

beforeAll(async () => {
  savedSettings = (await prisma.appSetting.findMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } })).map((r) => ({ key: r.key, value: r.value, updatedById: r.updatedById }));
  [seller, otherSeller, opsMember, viewer, admin] = await Promise.all([mk('Seller'), mk('Otherseller'), mk('Ops'), mk('Viewer', { systemRole: 'VIEWER' }), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const salesTeam = await unit('Sales A', 'TEAM', await dept('SALES'));
  const otherSales = await unit('Sales B', 'TEAM', await dept('SALES'));
  const opsTeam = await unit('Ops team', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  await prisma.membership.createMany({
    data: [
      { userId: seller.id, unitId: salesTeam },
      { userId: otherSeller.id, unitId: otherSales },
      { userId: opsMember.id, unitId: opsTeam },
      { userId: viewer.id, unitId: salesTeam },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `dp_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `dp ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  projectId = await mkProject('A', opsTeam, profileId);
  otherProjectId = await mkProject('B', opsTeam, profileId);
  // T-334 / ADR 0071 §6: a Sales member reaches only the projects of the profiles they hold now; the seller holds this one.
  holdShifts.push(await holdProfile(prisma, seller.id, profileId));
  orderId = (
    await prisma.order.create({ data: { projectId, orderKey: `FO-${tag}`, orderNumber: `FO-${tag}`, kamStatus: 'WIP', deliveredByTeamId: opsTeam }, select: { id: true } })
  ).id;
  setAiProviderForTests(spy);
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
  setAiProviderForTests(null);
  const userIds = [seller, otherSeller, opsMember, viewer, admin].map((u) => u.id);
  const ids = [projectId, otherProjectId];
  await prisma.aiResult.deleteMany({ where: { OR: [{ projectId: { in: ids } }, { userId: { in: userIds } }] } });
  await prisma.aiCall.deleteMany({ where: { OR: [{ projectId: { in: ids } }, { userId: { in: userIds } }] } });
  await prisma.rateLimitCounter.deleteMany({ where: { key: { startsWith: 'ai-run:' } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: [AI_ENABLED_KEY, AI_CAP_KEY] } } });
  for (const s of savedSettings) await prisma.appSetting.create({ data: { key: s.key, value: s.value as never, updatedById: s.updatedById } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('delivery proof upload', () => {
  it('gives a Sales person who sees the project a presigned PUT scoped to the project', async () => {
    const res = await upload(seller, { projectId, contentType: 'image/webp', size: 1000 });
    expect(res.status).toBe(200);
    expect(res.body.data.key).toMatch(new RegExp(`^delivery-proof/${projectId}/[0-9a-f-]{36}\\.webp$`));
    expect(res.body.data).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/webp' } });
  });

  it('refuses other types and files over 5 MB', async () => {
    for (const contentType of ['application/pdf', 'image/gif', 'image/svg+xml', 'text/html']) {
      expect((await upload(seller, { projectId, contentType, size: 1000 })).status).toBe(400);
    }
    expect((await upload(seller, { projectId, contentType: 'image/png', size: PROOF_MAX_BYTES + 1 })).status).toBe(400);
    expect((await upload(seller, { projectId, contentType: 'image/png', size: PROOF_MAX_BYTES })).status).toBe(200);
    expect((await upload(seller, { projectId, contentType: 'image/png', size: 0 })).status).toBe(400);
  });

  it('only Sales people who can see the project', async () => {
    const body = { projectId, contentType: 'image/png', size: 100 };
    expect((await upload(otherSeller, body)).status).toBe(404); // Sales, other team's profile
    expect((await upload(opsMember, body)).status).toBe(404); // sees the project, not Sales
    expect([403, 404]).toContain((await upload(viewer, body)).status); // Sales team, but a read-only Viewer
    expect((await upload(admin, body)).status).toBe(404); // not in Sales
    expect((await upload(seller, { ...body, projectId: randomUUID() })).status).toBe(404);
  });
});

describe('delivery proof check', () => {
  it('sends the image inline and stores the result shape only; the order status is unchanged', async () => {
    const before = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { kamStatus: true, opsStage: true, updatedAt: true } });
    const warn = vi.spyOn(console, 'warn');
    const log = vi.spyOn(console, 'log');
    const err = vi.spyOn(console, 'error');
    const key = await uploadAndStore();
    const res = await check(seller, key);
    expect(res.status).toBe(202);
    const id = res.body.data.resultId as string;
    await runAiJob(id);

    expect(asked).toHaveLength(1);
    expect(asked[0].files).toEqual([{ mimeType: 'image/png', dataBase64: PNG_B64 }]);
    expect(asked[0].prompt).toContain(`FO-${tag}`);
    expect(asked[0].prompt).toContain(`dp_${tag}`);

    const got = await request(app).get(`/api/v1/ai/results/${id}`).set(auth(seller.id));
    expect(got.status).toBe(200);
    expect(got.body.data).toMatchObject({
      status: 'OK',
      label: 'AI draft',
      text: 'Shows Delivered.',
      result: { delivered: 'yes', orderIdMatches: true, profileNameMatches: false, note: 'Shows Delivered.' },
    });

    const after = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { kamStatus: true, opsStage: true, updatedAt: true } });
    expect(after).toEqual(before);

    const row = await prisma.aiResult.findUniqueOrThrow({ where: { id }, select: { text: true, input: true, callId: true } });
    const call = await prisma.aiCall.findUniqueOrThrow({ where: { id: row.callId! } });
    const stored = JSON.stringify([row, call]);
    for (const leak of [PNG_B64, MARKER, asked[0].prompt, asked[0].system]) expect(stored).not.toContain(leak);
    const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls, ...err.mock.calls]);
    for (const leak of [PNG_B64, MARKER, `FO-${tag}`]) expect(logged).not.toContain(leak);
    warn.mockRestore();
    log.mockRestore();
    err.mockRestore();
  });

  it('a reply that is not JSON fails without storing text', async () => {
    reply = 'I think it was delivered';
    try {
      const key = await uploadAndStore();
      const res = await check(seller, key);
      await runAiJob(res.body.data.resultId);
      const row = await prisma.aiResult.findUniqueOrThrow({ where: { id: res.body.data.resultId } });
      expect(row.status).toBe('FAILED');
      expect(row.text).toBeNull();
    } finally {
      reply = '{"delivered":"yes","orderIdMatches":true,"profileNameMatches":false,"note":"Shows Delivered."}';
    }
  });

  it('refuses a key of another project, a missing upload, a wrong order and non-Sales people', async () => {
    const key = await uploadAndStore();
    expect((await check(otherSeller, key)).status).toBe(404);
    expect((await check(opsMember, key)).status).toBe(404);
    expect((await check(seller, key, otherProjectId)).status).toBe(404);
    expect((await check(seller, `delivery-proof/${projectId}/${randomUUID()}.png`)).status).toBe(404);
    expect((await check(seller, key, projectId, randomUUID())).status).toBe(404);
    expect((await check(seller, `chat/${seller.id}/${randomUUID()}-x.png`)).status).toBe(404);
  });

  it('a stored file that is not really an image is refused in the worker', async () => {
    const key = await uploadAndStore();
    state.stored.set(key, { bytes: Buffer.from(`<svg>${MARKER}</svg>`), contentType: 'image/png' });
    const res = await check(seller, key);
    await runAiJob(res.body.data.resultId);
    expect(asked).toHaveLength(0);
    expect((await prisma.aiResult.findUniqueOrThrow({ where: { id: res.body.data.resultId } })).status).toBe('FAILED');
  });

  it('cuts any reply to the fixed shape', () => {
    expect(parseProofResult('```json\n{"delivered":"maybe","orderIdMatches":"x","extra":1}\n```')).toEqual({
      delivered: 'unclear', orderIdMatches: null, profileNameMatches: null, note: '',
    });
    expect(() => parseProofResult('no')).toThrow();
  });
});
