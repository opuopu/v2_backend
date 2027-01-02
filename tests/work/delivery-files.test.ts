import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The files of a Delivery reach Sales: a member's Delivery with two files, once QC passes, shows both files to the
// profile holder, who can open them. A Super Admin's Delivery (no QC) does the same. Sales outside the project is refused.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => ({ size: 1000, contentType: 'image/png' }),
  copyObject: async () => undefined,
  putObject: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { buildKey } from '../../src/modules/File/file.service';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `DF-${tag}-${name}`, fullName: name, email: `df-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rakib: U, imran: U, nadia: U, tania: U, omar: U, admin: U;
const units: string[] = [];
const holdShifts: string[] = [];
let sourceId = '';
let crafters = '';
let harbor = '';
let profile = '';
let order = '';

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

beforeAll(async () => {
  [rakib, imran, nadia, tania, omar, admin] = await Promise.all([mk('Rakib'), mk('Imran'), mk('Nadia'), mk('Tania'), mk('Omar'), mk('Admin', { systemRole: 'SUPER_ADMIN' })]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  const teamB = await unit('Sales Team B', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tania.id, unitId: teamA },
      { userId: omar.id, unitId: teamB, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profileName = `df_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `df ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `DF-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `DF-${tag}-1`, orderNumber: `DF-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `DF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ticketIds, order] } } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.ticket.updateMany({ where: { projectId: harbor, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
  await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS', stageBeforeWaiting: null, kamStatus: 'WIP', assigneeId: rakib.id } });
  await prisma.profileHold.updateMany({ where: { profileId: profile, endedAt: null }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER' } });
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
});

const ALL = { matchesRequest: true, linksWork: true, checkedDevices: true, messageClear: true };
const filesOf = (by: U) => [
  { key: buildKey('WORK_ATTACHMENT', by.id, 'homepage.png'), name: 'homepage.png', contentType: 'image/png', size: 2048 },
  { key: buildKey('WORK_ATTACHMENT', by.id, 'handover.pdf'), name: 'handover.pdf', contentType: 'application/pdf', size: 4096 },
];
const delivery = (as: U, attachments: ReturnType<typeof filesOf>) =>
  request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send({ kind: 'WORK_UPDATE', updateType: 'DELIVERY', body: `Final site and handover notes ${randomUUID()}`, orderId: order, attachments });
const download = (as: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));
const salesItem = async (id: string) => {
  const res = await request(app).get(`/api/v1/work/projects/${harbor}`).set(auth(nadia.id));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data.items as { id: string; attachments: { key: string; name: string }[] }[]).find((i) => i.id === id);
};

describe('Delivery files reach Sales', () => {
  it('a member Delivery with 2 files: after QC pass the holder sees and opens both; other Sales are refused', async () => {
    const files = filesOf(rakib);
    const posted = await delivery(rakib, files);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.data.held).toBe(true);
    const id = posted.body.data.itemId as string;
    // Held: Sales cannot see the item or open its files yet.
    expect(await salesItem(id)).toBeUndefined();
    expect((await download(nadia, files[0].key)).status).toBe(404);

    const pass = await request(app).post(`/api/v1/work/orders/${order}/qc-pass`).set(auth(imran.id)).send({ checklist: ALL });
    expect(pass.status, JSON.stringify(pass.body)).toBe(200);

    const item = await salesItem(id);
    expect(item?.attachments.map((a) => a.name)).toEqual(['homepage.png', 'handover.pdf']);
    for (const f of files) {
      const res = await download(nadia, f.key);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.url).toContain(f.key);
    }
    // Sales of another project: a teammate who does not hold this profile (403), another team's Head (not found).
    expect((await download(tania, files[0].key)).status).toBe(403);
    expect((await download(omar, files[1].key)).status).toBe(404);
  });

  it('a Super Admin Delivery (no QC) reaches Sales with its files', async () => {
    const files = filesOf(admin);
    const posted = await delivery(admin, files);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.data.held).toBe(false);
    const item = await salesItem(posted.body.data.itemId as string);
    expect(item?.attachments.map((a) => a.key)).toEqual(files.map((f) => f.key));
    for (const f of files) expect((await download(nadia, f.key)).status).toBe(200);
    expect((await download(omar, files[0].key)).status).toBe(404);
  });
});
