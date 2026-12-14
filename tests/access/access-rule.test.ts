import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-279 / ADR 0060 §5.3: one access rule. A Sales member's list (and its counts) holds only the projects of the
// profiles they hold now; since T-334 / ADR 0071 §6 they also open and post only there (403 on the rest of their own
// team, the full matrix is in held-only.test.ts). Another Sales team's
// project is "not found" everywhere. Leads, Managers, Super Admin and Viewer are unchanged. T-294: an Ops member with
// no order and no helper link sees none of the team's projects (the full Ops matrix is in ops-access.test.ts).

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

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `AR-${tag}-${name}`, fullName: name, email: `ar-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);

let holder: U, plain: U, leadA: U, manager: U, memberB: U, opsMember: U, opsLead: U, admin: U, viewer: U;
const units: string[] = [];
const P = { held: '', heldMaint: '', team: '', teamClosed: '', other: '' };
let shiftId = '';
let holdId = '';
let fileKey = '';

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

const ids = async (as: U, tab: 'WIP' | 'MAINTENANCE' | 'DELIVERED') => ((await get(as, `/projects?tab=${tab}`)).body.data as { id: string }[]).map((p) => p.id);
const openIds = async (as: U) => ((await get(as, '/open-projects')).body.data as { id: string }[]).map((p) => p.id);
const tabCounts = async (as: U) => (await get(as, '/tab-counts')).body.data as { open: number; wip: number; maintenance: number; delivered: number };
const myWork = async (as: U) => (await get(as, '/counts')).body.data.myWork as number;
const open = async (as: U, id: string) => (await get(as, `/projects/${id}?peek=1`)).status;
const download = (as: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));
const all = () => [P.held, P.heldMaint, P.team, P.teamClosed, P.other];

beforeAll(async () => {
  [holder, plain, leadA, manager, memberB, opsMember, opsLead, admin, viewer] = await Promise.all([
    mk('Holder'), mk('Plain'), mk('LeadA'), mk('Manager'), mk('MemberB'), mk('OpsMember'), mk('OpsLead'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('AR ops line', 'SERVICE_LINE', ops);
  const crafters = await unit('AR crafters', 'TEAM', opsLine);
  const otherOps = await unit('AR other ops', 'TEAM', opsLine);
  const salesLine = await unit('AR sales line', 'SERVICE_LINE', sales);
  const teamA = await unit('AR sales A', 'TEAM', salesLine);
  const teamB = await unit('AR sales B', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: holder.id, unitId: teamA },
      { userId: plain.id, unitId: teamA },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: manager.id, unitId: salesLine, position: 'HEAD' },
      { userId: memberB.id, unitId: teamB },
      { userId: opsMember.id, unitId: crafters },
      { userId: opsLead.id, unitId: crafters, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profile = async (n: string, salesTeamId: string) => (await prisma.profile.create({ data: { name: `ar_${tag}_${n}`, salesTeamId }, select: { id: true } })).id;
  const pA1 = await profile('a1', teamA);
  const pA2 = await profile('a2', teamA);
  const pB = await profile('b', teamB);
  const month = new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1));
  const sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName: `ar ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  units.push(`source:${sourceId}`);
  const project = (n: string, profileId: string, teamId: string, status: 'WIP' | 'MAINTENANCE' | 'DELIVERED') =>
    prisma.project
      .create({
        data: {
          orderNumber: `AR-${tag}-${n}`, sourceId, rowHash: n, profileName: `ar_${tag}_${n}`, profileId, clientUserId: `AR client ${tag} ${n}`,
          deliveredBy: 'x', teamId, serviceLineId: opsLine, status, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
          workOpen: status !== 'DELIVERED', workActivityAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  P.held = await project('held', pA1, crafters, 'WIP');
  P.heldMaint = await project('heldm', pA1, crafters, 'MAINTENANCE');
  P.team = await project('team', pA2, crafters, 'WIP');
  P.teamClosed = await project('closed', pA2, crafters, 'DELIVERED');
  P.other = await project('other', pB, otherOps, 'WIP');

  shiftId = (await prisma.shift.create({ data: { name: `AR shift ${tag}`, startTime: '09:00', endTime: '17:00' } })).id;
  const session = await prisma.shiftSession.create({ data: { userId: holder.id, shiftId, startedAt: new Date(), plannedEndAt: new Date(Date.now() + 8 * 3600_000) } });
  holdId = (await prisma.profileHold.create({ data: { profileId: pA1, userId: holder.id, shiftId, shiftSessionId: session.id, startedAt: new Date() } })).id;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `AR-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = all().filter(Boolean);
  await prisma.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workItemAttachment.deleteMany({ where: { item: { projectId: { in: projectIds } } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `AR-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ar_${tag}_` } } });
  for (const u of units.filter((x) => x.startsWith('source:'))) await prisma.sheetSource.deleteMany({ where: { id: u.slice(7) } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of units.filter((x) => !x.startsWith('source:')).reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('list: which projects each role sees', () => {
  // [role, user, projects expected in the lists, projects expected absent]
  const table = (): [string, U, string[], string[]][] => [
    ['Sales member holding', holder, [P.held, P.heldMaint], [P.team, P.teamClosed, P.other]],
    ['Sales member not holding', plain, [], all()],
    ['Sales Lead', leadA, [P.held, P.heldMaint, P.team, P.teamClosed], [P.other]],
    ['Sales Manager', manager, all(), []],
    ['Sales member of team B, not holding', memberB, [], all()],
    ['Ops member, not assigned and not a helper (T-294)', opsMember, [], all()],
    ['Ops Lead', opsLead, [P.held, P.heldMaint, P.team, P.teamClosed], [P.other]],
    ['Super Admin', admin, all(), []],
    ['Viewer', viewer, all(), []],
  ];

  it('lists running, maintenance and delivered tabs by the rule', async () => {
    for (const [role, u, shown, hidden] of table()) {
      const listed = [...(await ids(u, 'WIP')), ...(await ids(u, 'MAINTENANCE')), ...(await ids(u, 'DELIVERED'))];
      for (const id of shown) expect(listed, `${role} should list ${id}`).toContain(id);
      for (const id of hidden) expect(listed, `${role} should not list ${id}`).not.toContain(id);
    }
  });

  it('the Open tab follows the same list', async () => {
    for (const [role, u, shown, hidden] of table()) {
      const listed = await openIds(u);
      for (const id of shown.filter((x) => x !== P.teamClosed)) expect(listed, `${role} open ${id}`).toContain(id);
      for (const id of hidden) expect(listed, `${role} open ${id}`).not.toContain(id);
    }
  });

  it('tab counts and the menu count follow the held-profile list for Sales members', async () => {
    expect(await tabCounts(holder)).toEqual({ open: 2, wip: 1, maintenance: 1, delivered: 0 });
    expect(await myWork(holder)).toBe(2);
    expect(await tabCounts(plain)).toEqual({ open: 0, wip: 0, maintenance: 0, delivered: 0 });
    expect(await myWork(plain)).toBe(0);
    // Leads keep the whole team.
    expect(await tabCounts(leadA)).toMatchObject({ wip: 2, maintenance: 1, delivered: 1 });
  });
});

describe('open, items, files: held profile allowed, rest of the team 403, other team not found', () => {
  it('a Sales member opens only projects of profiles they hold (403 on the rest of the team), 404 for another team', async () => {
    for (const id of [P.held, P.heldMaint]) expect(await open(holder, id), `open ${id}`).toBe(200);
    for (const id of [P.team, P.teamClosed]) expect(await open(holder, id), `open ${id}`).toBe(403);
    for (const id of [P.held, P.heldMaint, P.team, P.teamClosed]) expect(await open(plain, id), `open ${id}`).toBe(403);
    for (const u of [holder, plain]) {
      expect(await open(u, P.other)).toBe(404);
      expect((await get(u, `/projects/${P.other}/history`)).status).toBe(404);
    }
    expect(await open(memberB, P.team)).toBe(404);
  });

  it('Leads, Managers, Super Admin and Viewer open as before; an unlinked Ops member gets 404 (T-294)', async () => {
    for (const u of [leadA, opsLead]) {
      expect(await open(u, P.team)).toBe(200);
      expect(await open(u, P.other)).toBe(404);
    }
    expect(await open(opsMember, P.team)).toBe(404);
    for (const u of [manager, admin, viewer]) for (const id of all()) expect(await open(u, id)).toBe(200);
  });

  it('a member posts only in a project they hold; another team and the Viewer cannot', async () => {
    const key = `WORK_ATTACHMENT/${holder.id}/${randomUUID()}-shot.png`;
    const res = await post(holder, `/projects/${P.held}/items`, {
      kind: 'CLIENT_MESSAGE', body: 'Client asks for a change', attachments: [{ key, name: 'shot.png', contentType: 'image/png', size: 1000 }],
    });
    expect(res.status).toBe(200);
    fileKey = key;
    expect((await post(plain, `/projects/${P.held}/items`, { kind: 'CLIENT_MESSAGE', body: 'x y' })).status).toBe(403);
    expect((await post(plain, `/projects/${P.other}/items`, { kind: 'CLIENT_MESSAGE', body: 'x y' })).status).toBe(404);
    expect((await post(memberB, `/projects/${P.team}/items`, { kind: 'CLIENT_MESSAGE', body: 'x y' })).status).toBe(404);
    expect((await post(viewer, `/projects/${P.team}/quick`, { phrase: 0 })).status).toBe(403);
    // The Lead sees the item.
    const items = (await get(leadA, `/projects/${P.held}?peek=1`)).body.data.items as { id: string }[];
    expect(items.map((i) => i.id)).toContain(res.body.data.itemId);
  });

  it('file links: the holder and the project team leads get a link; a non-holder 403; another Sales team 404', async () => {
    expect(fileKey).not.toBe('');
    for (const u of [holder, leadA, opsLead, viewer]) expect((await download(u, fileKey)).status).toBe(200);
    expect((await download(plain, fileKey)).status).toBe(403);
    for (const u of [memberB, opsMember]) expect((await download(u, fileKey)).status).toBe(404);
  });

  it('search never finds another team project, nor a team project the member does not hold', async () => {
    const found = ((await get(plain, `/search?q=${encodeURIComponent(`AR-${tag}`)}`)).body.data as { id: string }[]).map((p) => p.id);
    expect(found).not.toContain(P.other);
    expect(found).not.toContain(P.team);
  });
});

describe('release', () => {
  it('a released hold takes the projects out of the next list call and counts', async () => {
    expect(await ids(holder, 'WIP')).toContain(P.held);
    await prisma.profileHold.update({ where: { id: holdId }, data: { endedAt: new Date(), endedReason: 'END_SHIFT' } });
    expect(await ids(holder, 'WIP')).not.toContain(P.held);
    expect(await ids(holder, 'MAINTENANCE')).not.toContain(P.heldMaint);
    expect(await openIds(holder)).toEqual([]);
    expect(await myWork(holder)).toBe(0);
    // T-334: released, the project no longer opens by link either.
    expect(await open(holder, P.held)).toBe(403);
  });
});
