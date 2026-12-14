import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-334 / ADR 0071 §6: a Sales member opens only projects on profiles they hold now. Every route group that loads a
// project for a Sales member: holder 200, non-holder 403 (code PROFILE_NOT_HELD, naming the holder), after a shift
// change the old holder 403 and the new holder 200; the Sales Lead and the Operation Lead are unaffected; a project
// with no profile is unchanged. Security tests on a real database.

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
import { ASK_THREAD } from '../../src/modules/Ai/features/askThread';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HO-${tag}-${name}`, fullName: `${name} ${tag}`, email: `ho-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let holder: U, plain: U, leadA: U, opsLead: U, admin: U;
const units: string[] = [];
let sourceId = '';
let shiftId = '';
let holdId = '';
let profileId = '';
const P = { held: '', bare: '' };
let fileKey = '';
let itemId = '';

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
const startHold = async (userId: string) => {
  const session = await prisma.shiftSession.create({ data: { userId, shiftId, startedAt: new Date(), plannedEndAt: new Date(Date.now() + 8 * 3600_000) } });
  return (await prisma.profileHold.create({ data: { profileId, userId, shiftId, shiftSessionId: session.id, startedAt: new Date() } })).id;
};

// One request per route group, by project id.
const groups: [string, (as: U, id: string) => Promise<request.Response>][] = [
  ['project', (as, id) => request(app).get(`/api/v1/work/projects/${id}?peek=1`).set(auth(as.id))],
  ['history', (as, id) => request(app).get(`/api/v1/work/projects/${id}/history`).set(auth(as.id))],
  ['orders', (as, id) => request(app).get(`/api/v1/work/projects/${id}/orders`).set(auth(as.id))],
  ['tickets', (as, id) => request(app).get(`/api/v1/tickets/projects/${id}`).set(auth(as.id))],
  ['project record', (as, id) => request(app).get(`/api/v1/projects/${id}`).set(auth(as.id))],
];
const ai = (as: U, projectId: string) => request(app).post('/api/v1/ai/runs').set(auth(as.id)).send({ feature: ASK_THREAD, projectId, input: { question: 'What is late?' } });
const download = (as: U) => request(app).get('/api/v1/files/download-url').query({ key: fileKey }).set(auth(as.id));
const itemStatus = (as: U) => request(app).post(`/api/v1/work/items/${itemId}/status`).set(auth(as.id)).send({ status: 'ACKNOWLEDGED' });
const searchIds = async (as: U) =>
  ((await request(app).get(`/api/v1/work/search?q=${encodeURIComponent(`HO-${tag}`)}`).set(auth(as.id))).body.data as { id: string }[]).map((p) => p.id);
const groupIds = async (as: U) => {
  const res = await request(app).get(`/api/v1/work/search/groups?q=${encodeURIComponent(`HO-${tag}`)}`).set(auth(as.id));
  return (res.body.data.groups as { rows: { id?: string }[] }[]).flatMap((g) => g.rows.map((r) => r.id));
};

/** The holder got past the project check: no "not found" and no "not held" (AI may still be off or limited). */
const passesHold = async (res: Promise<request.Response>, label: string) => {
  const r = await res;
  expect(r.status, label).not.toBe(404);
  expect(r.body.code, label).not.toBe('PROFILE_NOT_HELD');
};

const expectNotHeld = (res: request.Response, label: string, holderName: string | null) => {
  expect(res.status, label).toBe(403);
  expect(res.body.code, label).toBe('PROFILE_NOT_HELD');
  expect(res.body.message, label).toContain(holderName ? `Held by ${holderName}` : 'is free');
  expect(res.body.message, label).toContain('take the profile to open');
};

beforeAll(async () => {
  [holder, plain, leadA, opsLead] = await Promise.all([mk('Holder'), mk('Plain'), mk('LeadA'), mk('OpsLead')]);
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  const opsLine = await unit('HO ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('HO crafters', 'TEAM', opsLine);
  const teamA = await unit('HO sales A', 'TEAM', await unit('HO sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: holder.id, unitId: teamA },
      { userId: plain.id, unitId: teamA },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: opsLead.id, unitId: crafters, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `ho_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  const month = new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1));
  sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName: `ho ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  const project = (n: string, pid: string | null) =>
    prisma.project
      .create({
        data: {
          orderNumber: `HO-${tag}-${n}`, sourceId, rowHash: n, profileName: `ho_${tag}_${n}`, profileId: pid, clientUserId: `HO client ${tag} ${n}`,
          deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
          workOpen: true, workActivityAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  P.held = await project('held', profileId);
  P.bare = await project('bare', null);
  shiftId = (await prisma.shift.create({ data: { name: `HO shift ${tag}`, startTime: '09:00', endTime: '17:00' } })).id;
  holdId = await startHold(holder.id);
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `HO-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = Object.values(P).filter(Boolean);
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.aiResult.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.aiCall.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workItemAttachment.deleteMany({ where: { item: { projectId: { in: projectIds } } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('T-334 · a Sales member opens only the profiles they hold', () => {
  it('items: the holder posts (with a file); a non-holder gets 403 naming the holder', async () => {
    const key = `WORK_ATTACHMENT/${holder.id}/${randomUUID()}-shot.png`;
    const res = await request(app)
      .post(`/api/v1/work/projects/${P.held}/items`)
      .set(auth(holder.id))
      .send({ kind: 'CLIENT_MESSAGE', body: 'Client asks for a change', attachments: [{ key, name: 'shot.png', contentType: 'image/png', size: 1000 }] });
    expect(res.status).toBe(200);
    fileKey = key;
    // An item sent to Operation, for the item status route.
    itemId = res.body.data.itemId;
    expectNotHeld(await request(app).post(`/api/v1/work/projects/${P.held}/items`).set(auth(plain.id)).send({ kind: 'CLIENT_MESSAGE', body: 'x y' }), 'post', `Holder ${tag}`);
    expectNotHeld(await itemStatus(plain), 'item status', `Holder ${tag}`);
  });

  it('project, history, orders, tickets and the project record: holder 200, non-holder 403', async () => {
    for (const [label, call] of groups) {
      expect((await call(holder, P.held)).status, label).toBe(200);
      expectNotHeld(await call(plain, P.held), label, `Holder ${tag}`);
    }
  });

  it('files: holder gets a link, non-holder 403', async () => {
    expect((await download(holder)).status).toBe(200);
    expectNotHeld(await download(plain), 'download', `Holder ${tag}`);
  });

  it('AI help: the holder passes the project check, a non-holder gets 403', async () => {
    await passesHold(ai(holder, P.held), 'ai as holder');
    expectNotHeld(await ai(plain, P.held), 'ai', `Holder ${tag}`);
  });

  it('search: the holder finds the project, a non-holder does not', async () => {
    expect(await searchIds(holder)).toContain(P.held);
    expect(await searchIds(plain)).not.toContain(P.held);
    expect(await groupIds(holder)).toContain(P.held);
    expect(await groupIds(plain)).not.toContain(P.held);
  });

  it('the Sales Lead and the Operation Lead are unaffected', async () => {
    for (const u of [leadA, opsLead]) {
      for (const [label, call] of groups) expect((await call(u, P.held)).status, `${label} as lead`).toBe(200);
      expect((await download(u)).status).toBe(200);
      await passesHold(ai(u, P.held), 'ai as lead');
    }
    expect(await searchIds(leadA)).toContain(P.held);
  });

  it('a project with no profile is unchanged: the Sales member gets 404, the Operation Lead opens it', async () => {
    expect((await groups[0][1](plain, P.bare)).status).toBe(404);
    expect((await groups[0][1](opsLead, P.bare)).status).toBe(200);
  });

  it('after a shift change the old holder gets 403 and the new holder 200', async () => {
    await prisma.profileHold.update({ where: { id: holdId }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    // While free: "free — take the profile to open".
    expectNotHeld(await groups[0][1](holder, P.held), 'free', null);
    await startHold(plain.id);
    for (const [label, call] of groups) {
      expectNotHeld(await call(holder, P.held), `${label} old holder`, `Plain ${tag}`);
      expect((await call(plain, P.held)).status, `${label} new holder`).toBe(200);
    }
    expectNotHeld(await download(holder), 'download old holder', `Plain ${tag}`);
    expect((await download(plain)).status).toBe(200);
    expectNotHeld(await ai(holder, P.held), 'ai old holder', `Plain ${tag}`);
    expect(await searchIds(holder)).not.toContain(P.held);
    expect(await searchIds(plain)).toContain(P.held);
  });
});
