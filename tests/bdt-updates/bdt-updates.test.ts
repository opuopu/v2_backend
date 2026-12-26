import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0123: BDT's one-way Send update. Who sends, who it goes to, who sees and marks it Sent, and the closed BDT threads.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => ({ size: 1000, contentType: 'image/png' }),
  copyObject: async () => undefined,
  putObject: async () => undefined,
  deleteObject: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `BU-${tag}-${name}`, fullName: `${name} ${tag}`, email: `bu-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const fileOf = (as: U, purpose = 'BDT_UPDATE_FILE') => ({ key: `${purpose}/${as.id}/${randomUUID()}-shot.png`, name: 'shot.png', contentType: 'image/png', size: 2048 });

let bdt1: U, bdt2: U, holder: U, head: U, deputy: U, otherSales: U, headB: U, admin: U;
let profA = '';
let profB = '';
let profC = '';
let profOff = '';
const units: string[] = [];
const shifts: string[] = [];
const projects: string[] = [];

const dept = async (kind: 'SALES' | 'BDT') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT', isActive: true }, select: { id: true } });
  if (found) return found.id;
  const c = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(c.id);
  return c.id;
};
const team = async (name: string, parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type: 'TEAM', parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const send = (as: U, profileId: string, over: object = {}) =>
  post(as, '/bdt-updates', { kind: 'UPDATE', profileId, clientName: `Client ${tag}`, orderRef: `FO-${tag}`, amount: 150, message: 'Logo first draft is ready', ...over });

beforeAll(async () => {
  [bdt1, bdt2, holder, head, deputy, otherSales, headB, admin] = await Promise.all([
    mk('Bdt1'), mk('Bdt2'), mk('Holder'), mk('Head'), mk('Deputy'), mk('Other'), mk('HeadB'), mk('Admin', { systemRole: 'SUPER_ADMIN' }),
  ]);
  const bdt = await dept('BDT');
  const sales = await dept('SALES');
  const teamA = await team('BU A', sales);
  const teamB = await team('BU B', sales);
  const teamC = await team('BU C', sales);
  await prisma.membership.createMany({
    data: [
      { userId: bdt1.id, unitId: bdt },
      { userId: bdt2.id, unitId: bdt },
      { userId: holder.id, unitId: teamA },
      { userId: head.id, unitId: teamA, position: 'HEAD' },
      { userId: deputy.id, unitId: teamA, position: 'DEPUTY' },
      { userId: otherSales.id, unitId: teamA },
      { userId: headB.id, unitId: teamB, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profile = async (name: string, salesTeamId: string | null, isActive = true) => (await prisma.profile.create({ data: { name: `bu_${name}_${tag}`, salesTeamId, isActive }, select: { id: true } })).id;
  profA = await profile('a', teamA);
  profB = await profile('b', teamB);
  profC = await profile('c', teamC);
  profOff = await profile('off', teamA, false);
  shifts.push(await holdProfile(prisma, holder.id, profA));
});

afterAll(async () => {
  const users = [bdt1, bdt2, holder, head, deputy, otherSales, headB, admin].map((u) => u.id);
  const ids = (await prisma.bdtUpdate.findMany({ where: { createdById: { in: users } }, select: { id: true } })).map((r) => r.id);
  await prisma.bdtUpdate.deleteMany({ where: { id: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: users } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.updateMany({ where: { id: { in: projects } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: users } }, { entityId: { in: ids } }] } });
  await dropHolds(prisma, users, shifts);
  await prisma.profile.deleteMany({ where: { id: { in: [profA, profB, profC, profOff] } } });
  await prisma.membership.deleteMany({ where: { userId: { in: users } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('sending', () => {
  it('only BDT members send; Sales, the Super Admin and no session are refused', async () => {
    for (const u of [holder, head, admin]) expect((await send(u, profA)).status).toBe(403);
    expect((await request(app).post('/api/v1/bdt-updates').send({})).status).toBe(401);
    const res = await send(bdt1, profA, { kind: 'DELIVERY', file: fileOf(bdt1) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ kind: 'DELIVERY', status: 'OPEN', amount: 150, orderRef: `FO-${tag}`, via: 'HOLDER' });
    expect(await prisma.auditLog.count({ where: { entity: 'BDT_UPDATE', entityId: res.body.data.id, action: 'CREATE' } })).toBe(1);
  });

  it('checks the fields, the profile and the file', async () => {
    expect((await send(bdt1, profA, { message: '' })).status).toBe(400);
    expect((await send(bdt1, profOff)).status).toBe(400);
    expect((await send(bdt1, profA, { file: fileOf(bdt2) })).status).toBe(400);
    expect((await send(bdt1, profA, { file: fileOf(bdt1, 'AVATAR') })).status).toBe(400);
    expect((await send(bdt1, profA, { file: { ...fileOf(bdt1), size: 4 * 1024 * 1024 } })).status).toBe(400);
    expect((await send(bdt1, profA, { amount: null })).status).toBe(201);
  });

  it('goes to the holder, else the team Head, else is refused with 409', async () => {
    const a = await send(bdt1, profA);
    expect(a.body.data.to.id).toBe(holder.id);
    const b = await send(bdt1, profB);
    expect([b.status, b.body.data.to.id, b.body.data.via]).toEqual([201, headB.id, 'TEAM_HEAD']);
    const c = await send(bdt1, profC);
    expect([c.status, c.body.message]).toEqual([409, 'This profile has no holder or team leader yet.']);
    const n = await prisma.notification.findFirst({ where: { recipientId: headB.id, type: 'BDT_UPDATE_NEW' }, select: { payload: true } });
    expect(n?.payload).toMatchObject({ bdtUpdateId: b.body.data.id });
  });

  it('suggests profiles with the holder and where an update would go', async () => {
    expect((await get(holder, `/bdt-updates/profiles?q=bu_`)).status).toBe(403);
    const res = await get(bdt1, `/bdt-updates/profiles?q=${tag}`);
    expect(res.status).toBe(200);
    const byId = new Map((res.body.data as { id: string }[]).map((p) => [p.id, p]));
    expect(byId.get(profA)).toMatchObject({ holder: { id: holder.id }, goesTo: { id: holder.id, via: 'HOLDER' }, team: `BU A ${tag}` });
    expect(byId.get(profB)).toMatchObject({ holder: null, goesTo: { id: headB.id, via: 'TEAM_HEAD' } });
    expect(byId.get(profC)).toMatchObject({ goesTo: null });
    expect(byId.has(profOff)).toBe(false);
  });

  it('My updates lists only the sender’s own, newest first', async () => {
    await send(bdt2, profA, { orderRef: `MINE-${tag}` });
    const mine = await get(bdt2, '/bdt-updates/mine');
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((r: { orderRef: string }) => r.orderRef)).toEqual([`MINE-${tag}`]);
    expect(mine.body.meta).toMatchObject({ page: 1, total: 1 });
    const all = await get(bdt1, '/bdt-updates/mine?limit=50');
    const times = all.body.data.map((r: { createdAt: string }) => r.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
  });
});

describe('the holder side', () => {
  it('the recipient, the holder, the team Head and Deputy and the Super Admin see it; other Sales and BDT do not', async () => {
    const res = await send(bdt1, profA, { orderRef: `SEE-${tag}` });
    const id = res.body.data.id as string;
    const sees = async (u: U) => ((await get(u, '/bdt-updates/inbox?status=OPEN&limit=50')).body.data as { id: string }[]).some((r) => r.id === id);
    for (const u of [holder, head, deputy, admin]) expect(await sees(u)).toBe(true);
    for (const u of [otherSales, bdt1, bdt2, headB]) expect(await sees(u)).toBe(false);
    const forB = await send(bdt1, profB);
    expect(((await get(headB, '/bdt-updates/inbox')).body.data as { id: string }[]).some((r) => r.id === forB.body.data.id)).toBe(true);
    const counts = await get(holder, '/work/counts');
    expect(counts.body.data.bdtToSend).toBeGreaterThan(0);
    expect((await get(otherSales, '/work/counts')).body.data.bdtToSend).toBe(0);
  });

  it('Mark sent needs a proof file of the caller, only the people who see it, and only once', async () => {
    const res = await send(bdt1, profA, { orderRef: `SENT-${tag}`, file: fileOf(bdt1) });
    const id = res.body.data.id as string;
    expect((await post(head, `/bdt-updates/${id}/sent`, {})).status).toBe(400);
    expect((await post(head, `/bdt-updates/${id}/sent`, { proof: fileOf(holder) })).status).toBe(400);
    expect((await post(head, `/bdt-updates/${id}/sent`, { proof: fileOf(head, 'SENT_PROOF') })).status).toBe(400);
    for (const u of [otherSales, bdt1, headB]) expect((await post(u, `/bdt-updates/${id}/sent`, { proof: fileOf(u) })).status).toBe(403);
    expect((await post(head, `/bdt-updates/${randomUUID()}/sent`, { proof: fileOf(head) })).status).toBe(404);

    const proof = fileOf(holder);
    const ok = await post(holder, `/bdt-updates/${id}/sent`, { proof, note: 'Sent on Fiverr' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'SENT', sentBy: { id: holder.id }, proof: { key: proof.key }, proofNote: 'Sent on Fiverr' });
    const again = await post(head, `/bdt-updates/${id}/sent`, { proof: fileOf(head) });
    expect([again.status, again.body.message]).toEqual([409, 'This update is already marked sent.']);
    expect(await prisma.notification.count({ where: { recipientId: bdt1.id, type: 'BDT_UPDATE_SENT', payload: { path: ['bdtUpdateId'], equals: id } } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entity: 'BDT_UPDATE', entityId: id, action: 'STATUS_CHANGE' } })).toBe(1);
    const sent = await get(head, '/bdt-updates/inbox?status=SENT&limit=50');
    expect(sent.body.data.some((r: { id: string }) => r.id === id)).toBe(true);
    expect(sent.body.meta.counts.sent).toBeGreaterThan(0);

    // The files open for the sender and the holder side, not for other Sales.
    const dl = (u: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(u.id));
    const file = res.body.data.file.key as string;
    for (const u of [bdt1, holder, head, admin]) expect((await dl(u, file)).status).toBe(200);
    for (const u of [bdt1, head]) expect((await dl(u, proof.key)).status).toBe(200);
    for (const u of [otherSales, bdt2]) {
      expect((await dl(u, file)).status).toBe(403);
      expect((await dl(u, proof.key)).status).toBe(403);
    }
  });
});

describe('old BDT order threads', () => {
  it('take no new posts, and still read', async () => {
    const add = await post(bdt1, '/work/bdt/orders', { profileId: profA, clientName: `Thread ${tag}`, orderId: `TH-${tag}`, amount: 10 });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    projects.push(add.body.data.projectId);
    const projectId = add.body.data.projectId as string;
    for (const [u, kind] of [[bdt1, 'WORK_UPDATE'], [holder, 'CLIENT_MESSAGE'], [admin, 'WORK_UPDATE']] as const) {
      const res = await post(u, `/work/projects/${projectId}/items`, { kind, body: 'Hello there', attachments: [], readyToShare: false });
      expect([res.status, res.body.message]).toEqual([403, 'BDT now sends updates from Send update.']);
    }
    expect((await get(holder, `/work/projects/${projectId}`)).status).toBe(200);
  });
});
