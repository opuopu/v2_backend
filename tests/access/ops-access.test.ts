import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-294 / ADR 0060 §6.3: an Ops member sees, opens and posts only in projects where they are the assignee of an order
// or a helper; every other project is "not found" on every route. Ops Leads keep their team, Managers every team under
// them. Visibility is read from the database on every call, so a reassign or a helper removal takes effect at once.

const seen = vi.hoisted(() => ({ events: [] as { userIds: string[]; event: Record<string, unknown> }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const cast = async (userIds: string[], event: Record<string, unknown>) => {
    seen.events.push({ userIds, event });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: cast, broadcastStrict: cast, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));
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
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OV-${tag}-${name}`, fullName: name, email: `ov-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const send = (as: U, method: 'post' | 'delete', path: string, body: object = {}) => request(app)[method](`/api/v1${path}`).set(auth(as.id)).send(body);

// Nusrat: assignee of the order on P.a. Hasan: helper on P.h. Rafi: in the team, neither. Omar: member of another Ops
// team. Imran: Ops Lead of Crafters. Mona: service line Head (Manager). Nadia: Sales member, Lina: Sales Lead.
const holdShifts: string[] = [];
let nusrat: U, hasan: U, rafi: U, omar: U, imran: U, mona: U, nadia: U, lina: U;
const units: string[] = [];
const P = { a: '', h: '', none: '', other: '' };
const O = { a: '', other: '' };
let sourceId = '';
let profileId = '';
let fileKey = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const id = (await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

const allP = () => [P.a, P.h, P.none, P.other];
const listed = async (as: U): Promise<string> =>
  JSON.stringify([
    (await get(as, '/work/projects?tab=WIP')).body.data,
    (await get(as, '/work/open-projects')).body.data,
    (await get(as, `/work/search?q=${encodeURIComponent(`OV-${tag}`)}`)).body.data,
  ]);
const opens = async (as: U, id: string) => (await get(as, `/work/projects/${id}?peek=1`)).status;

beforeAll(async () => {
  [nusrat, hasan, rafi, omar, imran, mona, nadia, lina] = await Promise.all(['Nusrat', 'Hasan', 'Rafi', 'Omar', 'Imran', 'Mona', 'Nadia', 'Lina'].map(mk));
  const opsLine = await unit('OV ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('OV crafters', 'TEAM', opsLine);
  const otherOps = await unit('OV other ops', 'TEAM', opsLine);
  const teamA = await unit('OV sales A', 'TEAM', await unit('OV sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: hasan.id, unitId: crafters },
      { userId: rafi.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: omar.id, unitId: otherOps },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `ov_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  // T-334 / ADR 0071 §6: a Sales member posts only on the profiles they hold now; Nadia holds this one.
  holdShifts.push(await holdProfile(prisma, nadia.id, profileId));
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ov ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  const project = async (n: string, teamId: string) =>
    (
      await prisma.project.create({
        data: {
          orderNumber: `OV-${tag}-${n}`, sourceId, rowHash: n, profileName: `ov_${tag}_a`, profileId, clientUserId: `OV client ${tag} ${n}`, name: `OV ${n}`,
          deliveredBy: 'x', teamId, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(), workOpen: true, workActivityAt: new Date(),
        },
        select: { id: true },
      })
    ).id;
  P.a = await project('a', crafters);
  P.h = await project('h', crafters);
  P.none = await project('none', crafters);
  P.other = await project('other', otherOps);
  const order = async (projectId: string, n: string, assigneeId: string | null) => {
    const id = (await prisma.order.create({ data: { projectId, orderKey: `OV-${tag}-${n}`, orderNumber: `OV-${tag}-${n}`, kamStatus: 'WIP', assigneeId, assignedAt: assigneeId ? new Date() : null }, select: { id: true } })).id;
    await prisma.project.update({ where: { id: projectId }, data: { currentOrderId: id } });
    return id;
  };
  O.a = await order(P.a, 'oa', nusrat.id);
  await order(P.h, 'oh', null);
  await order(P.none, 'on', null);
  // Nusrat is (wrongly) on an order of another team's project: the team check still keeps it out of her reach.
  O.other = await order(P.other, 'oo', nusrat.id);
  await prisma.projectHelper.create({ data: { projectId: P.h, userId: hasan.id, addedById: imran.id } });

  // A file on P.a, posted by the assignee.
  fileKey = `WORK_ATTACHMENT/${nusrat.id}/${randomUUID()}-shot.png`;
  const res = await send(nusrat, 'post', `/work/projects/${P.a}/items`, { kind: 'WORK_UPDATE', body: 'Draft is up', attachments: [{ key: fileKey, name: 'shot.png', contentType: 'image/png', size: 1000 }] });
  expect(res.status).toBe(200);
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OV-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projectIds = allP().filter(Boolean);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entity: 'ORDER', entityId: { in: Object.values(O) } }, { entity: 'PROJECT_HELPER', entityId: { in: projectIds } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: { in: projectIds } }, data: { currentOrderId: null } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workItemAttachment.deleteMany({ where: { item: { projectId: { in: projectIds } } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.projectHelper.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(() => {
  seen.events = [];
});

describe('role by route matrix', () => {
  // [role, user, projects reached]; every other project of allP() must be "not found".
  const table = (): [string, U, string[]][] => [
    ['Ops member, assignee', nusrat, [P.a]],
    ['Ops member, helper', hasan, [P.h]],
    ['Ops member, neither', rafi, []],
    ['Ops member of another team', omar, []],
    ['Ops Lead', imran, [P.a, P.h, P.none]],
    ['Operation Manager', mona, allP()],
  ];

  it('lists, Open tab and search show only the reached projects', async () => {
    for (const [role, u, reach] of table()) {
      const text = await listed(u);
      for (const id of allP()) {
        if (reach.includes(id)) expect(text, `${role} lists ${id}`).toContain(id);
        else expect(text, `${role} must not list ${id}`).not.toContain(id);
      }
    }
  });

  it('the menu count follows the same list', async () => {
    const count = async (u: U) => (await get(u, '/work/counts')).body.data.myWork as number;
    expect(await count(rafi)).toBe(0);
    expect(await count(omar)).toBe(0);
    expect(await count(nusrat)).toBeGreaterThanOrEqual(1);
  });

  it('open, history, orders and tickets: 200 when reached, 404 otherwise', async () => {
    for (const [role, u, reach] of table()) {
      for (const id of allP()) {
        const want = reach.includes(id) ? 200 : 404;
        expect(await opens(u, id), `${role} open ${id}`).toBe(want);
        expect((await get(u, `/work/projects/${id}/history`)).status, `${role} history ${id}`).toBe(want);
        expect((await get(u, `/work/projects/${id}/orders`)).status, `${role} orders ${id}`).toBe(want);
        expect((await get(u, `/tickets/projects/${id}`)).status, `${role} tickets ${id}`).toBe(want);
      }
    }
  });

  it('posting: the assignee and the helper post; an unlinked member gets 404', async () => {
    expect((await send(hasan, 'post', `/work/projects/${P.h}/items`, { kind: 'WORK_UPDATE', body: 'Helping out' })).status).toBe(200);
    expect((await send(hasan, 'post', `/work/projects/${P.a}/items`, { kind: 'WORK_UPDATE', body: 'x y' })).status).toBe(404);
    expect((await send(rafi, 'post', `/work/projects/${P.none}/quick`, { phrase: 0 })).status).toBe(404);
    expect((await send(nusrat, 'post', `/work/projects/${P.other}/items`, { kind: 'WORK_UPDATE', body: 'x y' })).status).toBe(404);
  });

  it('file links follow the project: assignee, Lead and Manager get a link, others 404', async () => {
    const dl = (u: U) => request(app).get('/api/v1/files/download-url').query({ key: fileKey }).set(auth(u.id));
    for (const u of [nusrat, imran, mona]) expect((await dl(u)).status).toBe(200);
    for (const u of [hasan, rafi, omar]) expect((await dl(u)).status).toBe(404);
  });

  it('search groups: "My projects" holds only linked projects; Ops get no "My team" group', async () => {
    const res = await get(rafi, `/work/search/groups?q=${encodeURIComponent(`OV-${tag}`)}`);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body.data);
    for (const id of allP()) expect(text).not.toContain(id);
    expect((res.body.data.groups as { key: string }[]).map((g) => g.key)).not.toContain('team');
  });
});

describe('changes take effect on the next call', () => {
  it('reassign: the old assignee loses the project at once and gets assignment.changed; the new one gains it', async () => {
    expect(await opens(nusrat, P.a)).toBe(200);
    const res = await send(imran, 'post', `/work/orders/${O.a}/assign`, { assigneeId: rafi.id });
    expect(res.status).toBe(200);
    const changed = seen.events.filter((e) => e.event.type === 'assignment.changed').flatMap((e) => e.userIds);
    expect(changed).toContain(nusrat.id);
    expect(await opens(nusrat, P.a)).toBe(404);
    expect(await listed(nusrat)).not.toContain(P.a);
    expect(await opens(rafi, P.a)).toBe(200);
    expect(await listed(rafi)).toContain(P.a);

    // Nusrat gets no further events of the project.
    seen.events = [];
    expect((await send(nadia, 'post', `/work/projects/${P.a}/items`, { kind: 'CLIENT_MESSAGE', body: 'After the reassign' })).status).toBe(200);
    const after = seen.events.flatMap((e) => e.userIds);
    expect(after).toContain(rafi.id);
    expect(after).not.toContain(nusrat.id);
  });

  it('helper removal: the helper loses the project at once', async () => {
    expect(await opens(hasan, P.h)).toBe(200);
    expect((await send(imran, 'delete', `/work/projects/${P.h}/helpers/${hasan.id}`)).status).toBe(200);
    expect(await opens(hasan, P.h)).toBe(404);
    expect(await listed(hasan)).not.toContain(P.h);
  });
});
