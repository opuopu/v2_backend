import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-134 / ADR 0026: an update is a thread waiting on Operation, Sales or done, listed per side on My Work.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const order = (n: string) => `UT-${tag}-${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `UT-${tag}-${name}`, fullName: `Upd ${name}`, email: `ut-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, s1: U, s1b: U, s2: U, op: U, opLead: U, outsider: U, viewer: U;
const made: { depts: string[]; units: string[]; sources: string[] } = { depts: [], units: [], sources: [] };
let team1: string, team2: string, opsLine: string, opsTeam: string, opsTeam2: string;
let profile1: string, profile2: string;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.depts.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const move = (as: U, id: string, m: string, body: object = {}) => post(as, `/updates/${id}/${m}`, body);
const body = (n: string, profileId: string, over: Record<string, unknown> = {}) => ({
  profileId,
  // One client per order, so each create starts its own thread (ADR 0031 joins a client's updates).
  clientName: `client-${tag}-${n}`,
  orderNumber: order(n),
  updateTo: 'ORDER_PAGE_UPDATE',
  message: '<p>Work started</p>',
  ...over,
});
const create = async (as: U, n: string, profileId: string) => {
  const res = await post(as, '/update-sheet', body(n, profileId));
  expect(res.status).toBe(201);
  return res.body.data as { id: string; waitingOn: string; raisedBySide: string };
};
const activities = (entryId: string) => prisma.updateActivity.count({ where: { entryId } });
const waitingNotes = (entryId: string) =>
  prisma.notification.findMany({
    where: { type: 'UPDATE_WAITING', payload: { path: ['updateSheetId'], equals: entryId } },
    select: { recipientId: true },
  });
const inbox = (as: U, qs: string) => get(as, `/updates/inbox?${qs}`);
const ids = (res: request.Response) => (res.body.data.items as { id: string }[]).map((i) => i.id);

beforeAll(async () => {
  [admin, s1, s1b, s2, op, opLead, outsider, viewer] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('s1'),
    mk('s1b'),
    mk('s2'),
    mk('op'),
    mk('oplead'),
    mk('outsider'),
    mk('viewer', { systemRole: 'VIEWER' }),
  ]);
  const sales = await dept('SALES');
  const ops = await dept('OPERATION');
  team1 = await unit('Sales team 1', 'TEAM', sales);
  team2 = await unit('Sales team 2', 'TEAM', sales);
  opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  opsTeam = await unit('Ops team', 'TEAM', opsLine);
  opsTeam2 = await unit('Ops team 2', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: s1.id, unitId: team1 },
      { userId: s1b.id, unitId: team1 },
      { userId: s2.id, unitId: team2 },
      { userId: op.id, unitId: opsTeam },
      { userId: opLead.id, unitId: opsLine, position: 'HEAD' },
      { userId: outsider.id, unitId: opsTeam2 },
    ],
  });
  // A plain Operation member needs the create grant to write an update (client decision 2026-11-26).
  await prisma.userToolPermission.create({ data: { userId: op.id, permission: 'UPDATE_SHEET_CREATE', grantedById: admin.id } });
  invalidateOrgTree();

  const profile = (name: string, salesTeamId: string) =>
    prisma.profile.create({ data: { name: `ut_${tag}_${name}`, salesTeamId }, select: { id: true } }).then((p) => p.id);
  [profile1, profile2] = await Promise.all([profile('one', team1), profile('two', team2)]);

  const year = 2400 + Math.floor(Math.random() * 500);
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(year, 0, 1)), spreadsheetId: 'x', tabName: `ut ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  const project = (n: string, profileId: string) =>
    prisma.project
      .create({
        data: {
          orderNumber: order(n), sourceId, rowHash: n, profileName: `ut_${tag}_${n}`, profileId, clientUserId: `c-${tag}`,
          deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'),
          lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  const [p1] = await Promise.all([project('p1', profile1), project('p2', profile2), project('r1', profile1), project('r2', profile1)]);
  await prisma.issueEntry.create({
    data: { orderNumber: order('p1'), projectId: p1, clientName: `c-${tag}`, summary: `issue ${tag}`, serviceLineId: opsLine, teamId: opsTeam, createdById: admin.id },
  });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `UT-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.updateSheetEntry.deleteMany({ where: { orderNumber: { startsWith: `UT-${tag}-` } } });
  await prisma.issueEntry.deleteMany({ where: { orderNumber: { startsWith: `UT-${tag}-` } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `UT-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ut_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Operation sends, Sales marks sent', () => {
  it('reaches the owning sales team only, and lands under Done', async () => {
    const e = await create(op, 'p1', profile1);
    expect(e).toMatchObject({ raisedBySide: 'OPERATION', waitingOn: 'SALES' });

    expect(ids(await inbox(s1, 'tab=open&kind=update'))).toContain(e.id);
    expect(ids(await inbox(op, 'tab=others&kind=update'))).toContain(e.id);
    expect(ids(await inbox(op, 'tab=open&kind=update'))).not.toContain(e.id);
    for (const tab of ['open', 'others', 'done']) {
      expect(ids(await inbox(s2, `tab=${tab}&kind=all`))).not.toContain(e.id);
      expect(ids(await inbox(outsider, `tab=${tab}&kind=all`))).not.toContain(e.id);
    }
    expect((await get(s2, `/update-sheet/${e.id}`)).status).toBe(404);

    const before = await activities(e.id);
    const sent = await move(s1, e.id, 'sent');
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ waitingOn: 'DONE', doneBy: { id: s1.id } });
    expect(await activities(e.id)).toBe(before + 1);
    expect(ids(await inbox(s1, 'tab=done&kind=update'))).toContain(e.id);
    expect(ids(await inbox(s1, 'tab=open&kind=update'))).not.toContain(e.id);

    // A repeat changes nothing.
    expect((await move(s1, e.id, 'sent')).status).toBe(200);
    expect(await activities(e.id)).toBe(before + 1);
  });
});

describe('a Sales request', () => {
  it('waits on Operation, tells only Operation, and moves back and forth with one log row each', async () => {
    const r = await create(s1, 'r1', profile1);
    expect(r).toMatchObject({ raisedBySide: 'SALES', waitingOn: 'OPERATION' });
    // The Operation team and the Heads above it (the dev database may hold a department Head too); no Sales.
    const told = (await waitingNotes(r.id)).map((n) => n.recipientId);
    expect(told).toEqual(expect.arrayContaining([op.id, opLead.id]));
    for (const id of [s1.id, s1b.id, s2.id, outsider.id]) expect(told).not.toContain(id);

    let n = await activities(r.id);
    const answered = await move(op, r.id, 'answer', { message: '<p>Delivery tomorrow</p>' });
    expect(answered.status).toBe(200);
    expect(answered.body.data).toMatchObject({ waitingOn: 'SALES', message: '<p>Delivery tomorrow</p>' });
    expect(await activities(r.id)).toBe(++n);
    // The answer tells only the sales team.
    const afterAnswer = (await waitingNotes(r.id)).map((x) => x.recipientId);
    expect(afterAnswer.filter((id) => id === s1.id || id === s1b.id)).toHaveLength(2);
    expect(afterAnswer.filter((id) => id === op.id)).toHaveLength(1);

    expect((await move(op, r.id, 'answer', { message: '<p>Delivery tomorrow</p>' })).status).toBe(200);
    expect(await activities(r.id)).toBe(n);

    expect((await move(s1, r.id, 'needs-change', { reason: 'line one\nline two' })).status).toBe(400);
    expect((await move(s1, r.id, 'needs-change', {})).status).toBe(400);
    const back = await move(s1b, r.id, 'needs-change', { reason: 'Add the ETA' });
    expect(back.body.data.waitingOn).toBe('OPERATION');
    expect(await activities(r.id)).toBe(++n);
    expect((await move(s1b, r.id, 'needs-change', { reason: 'Add the ETA' })).status).toBe(200);
    expect(await activities(r.id)).toBe(n);

    expect((await move(op, r.id, 'answer', { message: '<p>ETA Friday</p>' })).body.data.waitingOn).toBe('SALES');
    expect((await move(s1, r.id, 'sent', { reference: 'REF-9' })).body.data).toMatchObject({ waitingOn: 'DONE', reference: 'REF-9' });
    n += 2;

    expect((await move(s1b, r.id, 'undo')).status).toBe(409);
    const undone = await move(s1, r.id, 'undo');
    expect(undone.body.data).toMatchObject({ waitingOn: 'SALES', sentAt: null, doneBy: null, reference: null });
    expect(await activities(r.id)).toBe(++n);
    expect((await move(s1, r.id, 'undo')).status).toBe(200);
    expect(await activities(r.id)).toBe(n);
  });

  it('refuses undo after the window', async () => {
    const e = await create(op, 'p2', profile2);
    await move(s2, e.id, 'sent');
    await prisma.updateSheetEntry.update({ where: { id: e.id }, data: { sentAt: new Date(Date.now() - 60_000) } });
    expect((await move(s2, e.id, 'undo')).status).toBe(409);
  });

  it('can be cancelled only by its raiser, while open', async () => {
    const r = await create(s1, 'r2', profile1);
    expect((await move(s1b, r.id, 'cancel')).status).toBe(403);
    const done = await move(s1, r.id, 'cancel');
    expect(done.body.data.waitingOn).toBe('DONE');
    expect(done.body.data.cancelledAt).not.toBeNull();
    const n = await activities(r.id);
    expect((await move(s1, r.id, 'cancel')).status).toBe(200);
    expect(await activities(r.id)).toBe(n);
  });

  it('refuses a request on an order that is not in the portal', async () => {
    expect((await post(s1, '/update-sheet', body('nope', profile1))).status).toBe(400);
  });
});

describe('who may move it', () => {
  it('gives the wrong side 409, a person outside the scope 404 and a Viewer 403', async () => {
    const e = await create(op, 'p1', profile1);
    expect((await move(op, e.id, 'sent')).status).toBe(409);
    expect((await move(op, e.id, 'needs-change', { reason: 'x' })).status).toBe(409);
    expect((await move(s1, e.id, 'answer', { message: '<p>x</p>' })).status).toBe(409);
    expect((await move(outsider, e.id, 'sent')).status).toBe(404);
    expect((await move(s2, e.id, 'sent')).status).toBe(404);
    expect((await move(viewer, e.id, 'sent')).status).toBe(403);
    expect((await prisma.updateSheetEntry.findUnique({ where: { id: e.id }, select: { waitingOn: true } }))?.waitingOn).toBe('SALES');
  });

  it('keeps the message rules on an answer', async () => {
    const r = await create(s1, 'r1', profile1);
    expect((await move(op, r.id, 'answer', { message: `<p>${'a'.repeat(2501)}</p>` })).status).toBe(400);
    expect((await move(op, r.id, 'answer', { message: '<p>Send me your WhatsApp</p>' })).status).toBe(400);
  });
});

describe('inbox', () => {
  it('counts match the list for every tab and kind, and a second sales team counts nothing of team 1', async () => {
    for (const who of [s1, s2, op, opLead, outsider]) {
      const badge = (await inbox(who, 'tab=open&kind=all')).body.data.badge;
      let openAll = 0;
      for (const kind of ['all', 'update', 'issue']) {
        for (const tab of ['open', 'others', 'done']) {
          const res = await inbox(who, `tab=${tab}&kind=${kind}&limit=100`);
          expect(res.status).toBe(200);
          expect(res.body.data.items).toHaveLength(res.body.data.counts[tab]);
          if (tab === 'open' && kind === 'all') openAll = res.body.data.items.length;
        }
      }
      expect(badge).toBe(openAll);
    }
    const team1Items = new Set(ids(await inbox(s1, 'tab=done&kind=all&limit=100')));
    for (const tab of ['open', 'others', 'done']) {
      for (const id of ids(await inbox(s2, `tab=${tab}&kind=all&limit=100`))) expect(team1Items.has(id)).toBe(false);
    }
    // The issue on a team 1 project is in team 1's queue, not team 2's.
    expect((await inbox(s1, 'tab=open&kind=issue')).body.data.counts.open).toBe(1);
    expect((await inbox(s2, 'tab=open&kind=issue')).body.data.counts.open).toBe(0);
  });

  it('pages oldest first with a cursor and no repeats', async () => {
    const all = ids(await inbox(op, 'tab=others&kind=all&limit=100'));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await inbox(op, `tab=others&kind=all&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...ids(res));
      cursor = res.body.data.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all);
    expect((await inbox(op, 'tab=open&cursor=bad')).status).toBe(400);
  });
});
