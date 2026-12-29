import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0123: BDT's one-way Send update. Who sends, who it goes to, who sees and marks it Sent, and the closed BDT threads.
// ADR 0125: only BDT sends; the holder sees and marks their profiles' updates on the same list; the Super Admin only looks.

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
  it('ADR 0133: titled links are saved (empty title becomes Link); only http(s), at most 10', async () => {
    const ok = await send(bdt1, profA, { links: [{ title: 'Logo files', url: 'https://drive.google.com/drive/folders/abc' }, { title: '  ', url: 'http://dropbox.com/s/x' }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.links).toEqual([
      { title: 'Logo files', url: 'https://drive.google.com/drive/folders/abc' },
      { title: 'Link', url: 'http://dropbox.com/s/x' },
    ]);
    for (const url of ['javascript:alert(1)', 'drive.google.com/x', 'ftp://a.com/f']) expect((await send(bdt1, profA, { links: [{ title: 'x', url }] })).status, url).toBe(400);
    const many = Array.from({ length: 11 }, (_, i) => ({ title: `L${i}`, url: `https://example.com/${i}` }));
    expect((await send(bdt1, profA, { links: many })).status).toBe(400);
    expect((await send(bdt1, profA)).body.data.links).toEqual([]);
  });

  it('the Order ID is optional: left out or blank, the update is saved without one', async () => {
    const blank = await send(bdt1, profA, { orderRef: '   ' });
    expect(blank.status, JSON.stringify(blank.body)).toBe(201);
    expect(blank.body.data.orderRef).toBe('');
    const none = await post(bdt1, '/bdt-updates', { kind: 'UPDATE', profileId: profA, clientName: `Client ${tag}`, message: 'No order yet' });
    expect(none.status, JSON.stringify(none.body)).toBe(201);
    expect(none.body.data.orderRef).toBe('');
  });

  it('BDT members send; Sales, the Super Admin and no session are refused', async () => {
    for (const u of [holder, head]) expect((await send(u, profA)).status).toBe(403);
    const bySa = await send(admin, profA, { orderRef: `SA-${tag}` });
    expect([bySa.status, bySa.body.message]).toEqual([403, 'Only BDT can send updates']);
    expect((await get(admin, `/bdt-updates/profiles?q=${tag}`)).status).toBe(403);
    expect((await request(app).post('/api/v1/bdt-updates').send({})).status).toBe(401);
    const res = await send(bdt1, profA, { kind: 'DELIVERY', file: fileOf(bdt1) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ kind: 'DELIVERY', status: 'OPEN', amount: 150, orderRef: `FO-${tag}`, via: 'HOLDER' });
    const audit = await prisma.auditLog.findMany({ where: { entity: 'BDT_UPDATE', entityId: res.body.data.id, action: 'CREATE' }, select: { meta: true, changes: true } });
    expect(audit).toHaveLength(1);
    // ADR 0124: no message, client name or order text in the audit line.
    const text = JSON.stringify(audit);
    for (const t of ['Logo first draft', `Client ${tag}`, `FO-${tag}`]) expect(text).not.toContain(t);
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
});

describe('ADR 0125: the holder side', () => {
  type Row = { id: string; profile: { id: string }; file: { key: string } | null; files: { key: string }[]; to: { id: string } };
  const rowsOf = async (u: U) => {
    const res = await get(u, `/bdt-updates?limit=50&q=${tag}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as Row[];
  };

  it('a Sales holder sees only the updates of the profiles they hold; others on the team see none', async () => {
    const a = (await send(bdt1, profA, { orderRef: `SEE-${tag}`, file: fileOf(bdt1) })).body.data.id as string;
    const b = (await send(bdt1, profB, { orderRef: `SEEB-${tag}` })).body.data.id as string;
    const mine = await rowsOf(holder);
    expect(mine.map((r) => r.id)).toContain(a);
    expect(mine.every((r) => r.profile.id === profA)).toBe(true);
    const row = mine.find((r) => r.id === a)!;
    expect(row.files.map((f) => f.key)).toEqual([row.file!.key]);
    for (const u of [head, deputy, otherSales]) expect((await rowsOf(u)).map((r) => r.id)).not.toContain(a);
    // Nobody holds profile B, so it went to its team Head, who sees it and nothing of profile A.
    const forHeadB = await rowsOf(headB);
    expect(forHeadB.map((r) => r.id)).toEqual(expect.arrayContaining([b]));
    expect(forHeadB.some((r) => r.profile.id === profA)).toBe(false);
    for (const u of [admin, bdt1, bdt2]) expect((await rowsOf(u)).map((r) => r.id)).toEqual(expect.arrayContaining([a, b]));
    expect((await get(holder, '/work/counts')).body.data.bdtToSend).toBeGreaterThan(0);
    expect((await get(otherSales, '/work/counts')).body.data.bdtToSend).toBe(0);
    expect((await get(admin, '/work/counts')).body.data.bdtToSend).toBe(0);
  });

  it('Mark sent: only the holder, with a proof file of their own, only once; the Super Admin cannot', async () => {
    const res = await send(bdt1, profA, { orderRef: `SENT-${tag}`, file: fileOf(bdt1) });
    const id = res.body.data.id as string;
    expect((await post(holder, `/bdt-updates/${id}/sent`, {})).status).toBe(400);
    expect((await post(holder, `/bdt-updates/${id}/sent`, { proof: fileOf(head) })).status).toBe(400);
    expect((await post(holder, `/bdt-updates/${id}/sent`, { proof: fileOf(holder, 'SENT_PROOF') })).status).toBe(400);
    for (const u of [head, deputy, otherSales, bdt1, headB, admin]) expect((await post(u, `/bdt-updates/${id}/sent`, { proof: fileOf(u) })).status).toBe(403);
    expect((await post(holder, `/bdt-updates/${randomUUID()}/sent`, { proof: fileOf(holder) })).status).toBe(404);

    const proof = fileOf(holder);
    const ok = await post(holder, `/bdt-updates/${id}/sent`, { proof, note: 'Sent on Fiverr' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'SENT', sentBy: { id: holder.id }, proof: { key: proof.key }, proofNote: 'Sent on Fiverr' });
    const again = await post(holder, `/bdt-updates/${id}/sent`, { proof: fileOf(holder) });
    expect([again.status, again.body.message]).toEqual([409, 'This update is already marked sent.']);
    expect(await prisma.notification.count({ where: { recipientId: bdt1.id, type: 'BDT_UPDATE_SENT', payload: { path: ['bdtUpdateId'], equals: id } } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entity: 'BDT_UPDATE', entityId: id, action: 'STATUS_CHANGE' } })).toBe(1);
    const listed = (await rowsOf(admin)).find((r) => r.id === id) as unknown as Record<string, unknown>;
    expect(listed).toMatchObject({ status: 'SENT', from: { id: bdt1.id }, to: { id: holder.id }, sentBy: { id: holder.id }, proof: { key: proof.key } });
    expect(listed.sentAt).toBeTruthy();

    // The files open for BDT, the Super Admin and the holder; not for other Sales, even the team Head.
    const dl = (u: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(u.id));
    const file = res.body.data.file.key as string;
    for (const u of [bdt1, bdt2, holder, admin]) {
      expect((await dl(u, file)).status).toBe(200);
      expect((await dl(u, proof.key)).status).toBe(200);
    }
    for (const u of [head, otherSales, headB]) {
      expect((await dl(u, file)).status).toBe(403);
      expect((await dl(u, proof.key)).status).toBe(403);
    }
  });

  it('the old inbox and mine routes are gone', async () => {
    expect((await get(holder, '/bdt-updates/inbox')).status).not.toBe(200);
    expect((await get(bdt1, '/bdt-updates/mine')).status).not.toBe(200);
  });
});

describe('ADR 0124: the Updates list', () => {
  type Row = { id: string; orderRef: string; canDelete: boolean };
  const list = async (u: U, query = '') => get(u, `/bdt-updates?limit=50&q=${tag}${query}`);
  const ids = (res: { body: { data: Row[] } }) => res.body.data.map((r) => r.id);

  it('the Super Admin and every BDT member see every update; other Sales and no session do not', async () => {
    const a = (await send(bdt1, profA, { orderRef: `LIST-${tag}` })).body.data.id as string;
    for (const u of [admin, bdt1, bdt2]) {
      const res = await list(u);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(ids(res)).toContain(a);
    }
    for (const u of [head, otherSales, headB]) expect(ids(await list(u))).not.toContain(a);
    expect((await request(app).get('/api/v1/bdt-updates')).status).toBe(401);
    expect((await get(bdt2, '/bdt-updates/profile-options')).body.data.some((p: { id: string }) => p.id === profA)).toBe(true);
    expect((await get(holder, '/bdt-updates/profile-options')).status).toBe(403);
    const mine = (await list(bdt1)).body.data.find((r: Row) => r.id === a);
    const theirs = (await list(bdt2)).body.data.find((r: Row) => r.id === a);
    expect([mine.canDelete, theirs.canDelete]).toEqual([true, false]);
  });

  it('filters by status, kind, profile, search and date, 30 a page', async () => {
    const upd = (await send(bdt1, profA, { orderRef: `F1-${tag}`, message: `needle-${tag}` })).body.data.id as string;
    const del = (await send(bdt1, profA, { kind: 'DELIVERY', orderRef: `F2-${tag}` })).body.data.id as string;
    const onB = (await send(bdt1, profB, { orderRef: `F3-${tag}` })).body.data.id as string;
    await post(holder, `/bdt-updates/${upd}/sent`, { proof: fileOf(holder) });
    await post(holder, `/bdt-updates/${del}/sent`, { proof: fileOf(holder) });
    const first = await list(admin);
    expect(first.body.meta.limit).toBe(50);
    expect((await get(admin, '/bdt-updates')).body.meta.limit).toBe(30);
    expect(ids(await list(admin, '&status=SENT'))).toContain(upd);
    expect(ids(await list(admin, '&status=SENT'))).not.toContain(del);
    expect(ids(await list(admin, '&status=DELIVERED'))).toEqual([del]);
    expect(ids(await list(admin, '&status=WIP'))).toContain(onB);
    expect(ids(await list(admin, '&status=WIP'))).not.toContain(upd);
    expect(ids(await list(admin, '&kind=DELIVERY'))).toContain(del);
    expect(ids(await list(admin, '&kind=DELIVERY'))).not.toContain(upd);
    expect(ids(await list(admin, `&profileId=${profB}`)).every((id) => id !== upd)).toBe(true);
    expect(ids(await list(admin, `&profileId=${profB}`))).toContain(onB);
    expect(ids(await get(admin, `/bdt-updates?q=needle-${tag}`))).toEqual([upd]);
    expect(ids(await get(admin, `/bdt-updates?q=F2-${tag}`))).toEqual([del]);
    expect((await list(admin, '&from=2000-01-01&to=2000-01-02')).body.data).toEqual([]);
    const today = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
    expect(ids(await list(admin, `&from=${today}&to=${today}`))).toContain(upd);
    expect((await list(admin, '&status=NOPE')).status).toBe(400);
  });
});

describe('ADR 0124: delete while WIP', () => {
  it('only the person who added it, only while WIP; the row, its notices and its file go', async () => {
    const removed: string[] = [];
    const { deleteUpdate } = await import('../../src/modules/BdtUpdate/bdtUpdate.service');
    const file = fileOf(bdt1);
    const id = (await send(bdt1, profA, { orderRef: `DEL-${tag}`, file })).body.data.id as string;
    for (const u of [bdt2, admin, holder]) expect((await request(app).delete(`/api/v1/bdt-updates/${id}`).set(auth(u.id))).status).toBe(403);
    expect((await request(app).delete(`/api/v1/bdt-updates/${randomUUID()}`).set(auth(bdt1.id))).status).toBe(404);
    const actor = { id: bdt1.id, systemRole: 'USER', accountStatus: 'ACTIVE', deleted: false, memberships: [] } as never;
    await deleteUpdate(actor, id, async (k) => void removed.push(k));
    expect(removed).toEqual([file.key]);
    expect(await prisma.bdtUpdate.count({ where: { id } })).toBe(0);
    expect(await prisma.notification.count({ where: { payload: { path: ['bdtUpdateId'], equals: id } } })).toBe(0);
    const audit = await prisma.auditLog.findMany({ where: { entity: 'BDT_UPDATE', entityId: id, action: 'DELETE' }, select: { meta: true, changes: true } });
    expect(audit).toEqual([{ meta: null, changes: null }]);

    const viaApi = (await send(bdt1, profA, { orderRef: `DEL2-${tag}` })).body.data.id as string;
    expect((await request(app).delete(`/api/v1/bdt-updates/${viaApi}`).set(auth(bdt1.id))).status).toBe(200);
    expect(await prisma.bdtUpdate.count({ where: { id: viaApi } })).toBe(0);
  });

  it('nobody deletes it once it is Sent', async () => {
    const id = (await send(bdt1, profA, { orderRef: `LOCK-${tag}` })).body.data.id as string;
    await post(holder, `/bdt-updates/${id}/sent`, { proof: fileOf(holder) });
    const res = await request(app).delete(`/api/v1/bdt-updates/${id}`).set(auth(bdt1.id));
    expect([res.status, res.body.message]).toEqual([409, 'This update is already sent to the client, so it stays.']);
    for (const u of [bdt2, admin]) expect((await request(app).delete(`/api/v1/bdt-updates/${id}`).set(auth(u.id))).status).toBe(403);
    expect(await prisma.bdtUpdate.count({ where: { id } })).toBe(1);
  });
});

describe('ADR 0124: 30 days after Sent or Delivered', () => {
  it('removes old Sent and Delivered updates completely and keeps WIP and recent ones', async () => {
    const { removeOldBdtUpdates } = await import('../../src/modules/BdtUpdate/bdtUpdate.service');
    const mkSent = async (ref: string, kind = 'UPDATE') => {
      const id = (await send(bdt1, profA, { orderRef: `${ref}-${tag}`, kind, file: fileOf(bdt1) })).body.data.id as string;
      await post(holder, `/bdt-updates/${id}/sent`, { proof: fileOf(holder) });
      return id;
    };
    const oldUpd = await mkSent('OLD1');
    const oldDel = await mkSent('OLD2', 'DELIVERY');
    const recent = await mkSent('NEW1');
    const wip = (await send(bdt1, profA, { orderRef: `WIP-${tag}` })).body.data.id as string;
    const longAgo = new Date(Date.now() - 31 * 86_400_000);
    await prisma.bdtUpdate.updateMany({ where: { id: { in: [oldUpd, oldDel] } }, data: { sentAt: longAgo } });
    await prisma.bdtUpdate.updateMany({ where: { id: wip }, data: { createdAt: longAgo } });
    const keys = (await prisma.bdtUpdate.findMany({ where: { id: { in: [oldUpd, oldDel] } }, select: { fileKey: true, proofKey: true } })).flatMap((r) => [r.fileKey, r.proofKey]);
    const removed: string[] = [];
    const out = await removeOldBdtUpdates(new Date(), 30, { only: [oldUpd, oldDel, recent, wip], remove: async (k) => void removed.push(k) });
    expect(out).toEqual({ removed: 2, failed: 0 });
    expect(removed.sort()).toEqual((keys as string[]).sort());
    expect((await prisma.bdtUpdate.findMany({ where: { id: { in: [oldUpd, oldDel, recent, wip] } }, select: { id: true } })).map((r) => r.id).sort()).toEqual([recent, wip].sort());
    expect(await prisma.notification.count({ where: { payload: { path: ['bdtUpdateId'], equals: oldUpd } } })).toBe(0);
    const audit = await prisma.auditLog.findMany({ where: { entity: 'BDT_UPDATE', entityId: { in: [oldUpd, oldDel] } }, select: { action: true, meta: true, changes: true } });
    expect(audit.filter((a) => a.action === 'PURGE')).toHaveLength(2);
    const text = JSON.stringify(audit);
    for (const t of ['Logo first draft', `Client ${tag}`, `OLD1-${tag}`]) expect(text).not.toContain(t);
  });

  it('a failed file removal keeps the row for the next night', async () => {
    const { removeOldBdtUpdates } = await import('../../src/modules/BdtUpdate/bdtUpdate.service');
    const id = (await send(bdt1, profA, { orderRef: `FAIL-${tag}`, file: fileOf(bdt1) })).body.data.id as string;
    await post(holder, `/bdt-updates/${id}/sent`, { proof: fileOf(holder) });
    await prisma.bdtUpdate.update({ where: { id }, data: { sentAt: new Date(Date.now() - 40 * 86_400_000) } });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await removeOldBdtUpdates(new Date(), 30, { only: [id], remove: async () => Promise.reject(new Error('S3 down')) });
    spy.mockRestore();
    expect(out).toEqual({ removed: 0, failed: 1 });
    expect(await prisma.bdtUpdate.count({ where: { id } })).toBe(1);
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
