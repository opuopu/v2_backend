import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0153: Reply in threads (replyToId) and the shared order link. Same team set-up as update-type.test.ts.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const flow = (as: { id: string }, path: string) => request(app).get(`/api/v1/flow${path}`).set(auth(as.id));
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WK-${tag}-${name}`, fullName: name, email: `wk-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1/work${path}`).set(auth(as.id)).send(body);

let rakib: U, sumaiya: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U, outsider: U, admin: U, viewer: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let harbor = '';
let other = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};

const view = async (as: U, id = harbor, peek = true) => (await get(as, `/projects/${id}${peek ? '?peek=1' : ''}`)).body.data;
const itemOf = async (as: U, itemId: string) => (await view(as)).items.find((i: { id: string }) => i.id === itemId);

const holdShifts: string[] = [];
beforeAll(async () => {
  [rakib, sumaiya, imran, mona, nadia, tanvir, lina, outsider, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Sumaiya'), mk('Imran'), mk('Mona'), mk('Nadia'), mk('Tanvir'), mk('Lina'), mk('Outsider'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const opsLine = await unit('Operation Department 1', 'SERVICE_LINE', ops);
  const crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other ops', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  const teamA = await unit('Sales Team A', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumaiya.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
      { userId: outsider.id, unitId: otherOps },
    ],
  });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `wk_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profile)); // T-279: Sales members list only held profiles
  const sourceId = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wk ${tag}`, createdById: admin.id }, select: { id: true } })).id;
  made.sources.push(sourceId);
  const project = (n: string, teamId: string, status: 'WIP' | 'MAINTENANCE') =>
    prisma.project
      .create({
        data: {
          orderNumber: `WK-${tag}-${n}`, sourceId, rowHash: n, profileName: `wk_${tag}_a`, profileId: profile, clientUserId: `Harbor Bites ${tag}`,
          deliveredBy: 'x', teamId, serviceLineId: opsLine, status, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
        },
        select: { id: true },
      })
      .then((p) => p.id);
  harbor = await project('harbor', crafters, 'WIP');
  other = await project('other', otherOps, 'MAINTENANCE');
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WK-${tag}-` } }, [rakib.id, sumaiya.id], true);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `WK-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: [harbor, other].filter(Boolean) } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WK-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wk_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

type Item = { id: string; body: string; replyTo: { id: string; author: string; body: string | null } | null };
const say = (as: U, body: string, extra: object = {}) => post(as, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body, ...extra });
const items = async (as: U) => (await view(as)).items as Item[];

describe('ADR 0153 · reply', () => {
  it('anyone who writes in the thread replies to anyone; the reply carries the quote for every reader', async () => {
    const first = await say(rakib, 'Homepage layout is ready for a look');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const firstId = first.body.data.itemId as string;
    // A Sales member, the Operation Team Lead and the Sales Team Lead each reply to an Operation member.
    for (const who of [nadia, imran, lina]) {
      const r = await say(who, `Thanks, looks good from here`, { replyToId: firstId });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const id = r.body.data.itemId as string;
      for (const reader of [rakib, nadia, imran]) {
        const got = (await items(reader)).find((i) => i.id === id);
        expect(got?.replyTo).toEqual({ id: firstId, author: 'Rakib', body: 'Homepage layout is ready for a look', mentions: [] });
      }
    }
    expect((await items(rakib)).find((i) => i.id === firstId)?.replyTo).toBeNull();
  });

  it('refuses a reply to a message of another thread or an unknown id', async () => {
    const elsewhere = await prisma.workItem.create({ data: { projectId: other, kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: 'Other thread note', status: 'NEW', createdById: outsider.id }, select: { id: true } });
    for (const replyToId of [elsewhere.id, randomUUID()]) {
      const r = await say(nadia, 'Replying across threads here', { replyToId });
      expect(r.status).toBe(400);
      expect(r.body.message).toBe('That message is not in this thread');
    }
  });

  it('refuses a reply to a deleted message; a reply kept after its original is deleted shows no text', async () => {
    const orig = await say(rakib, 'Fonts will change on Monday');
    const origId = orig.body.data.itemId as string;
    const reply = await say(nadia, 'Fine, please share the new fonts', { replyToId: origId });
    const replyId = reply.body.data.itemId as string;
    await prisma.workItem.update({ where: { id: origId }, data: { cancelledAt: new Date() } });
    expect((await say(nadia, 'One more note on the fonts', { replyToId: origId })).status).toBe(400);
    expect((await items(nadia)).find((i) => i.id === replyId)?.replyTo).toEqual({ id: origId, author: 'Rakib', body: null, mentions: [] });
  });

  it('a message held for QC shows no text in a quote', async () => {
    const held = await prisma.workItem.create({ data: { projectId: harbor, kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: 'Draft waiting on QC', qcState: 'PENDING', createdById: rakib.id }, select: { id: true } });
    const r = await prisma.workItem.create({ data: { projectId: harbor, kind: 'WORK_UPDATE', fromSide: 'OPERATION', body: 'Lead note on the draft', status: 'NEW', createdById: imran.id, replyToId: held.id }, select: { id: true } });
    expect((await items(nadia)).find((i) => i.id === r.id)?.replyTo?.body ?? null).toBeNull();
  });

  it('someone outside the thread cannot post a reply', async () => {
    const first = await say(rakib, 'Checkout page copy is done');
    const r = await say(outsider, 'Replying from another team', { replyToId: first.body.data.itemId });
    expect(r.status).not.toBe(200);
  });
});

describe('ADR 0153 · shared order link', () => {
  let orderId = '';
  beforeAll(async () => {
    const found = await prisma.order.findFirst({ where: { projectId: harbor }, select: { id: true } });
    orderId = found?.id ?? (await prisma.order.create({ data: { projectId: harbor, orderKey: `WK-${tag}-o`, orderNumber: `WK-${tag}-o`, kamStatus: 'WIP' }, select: { id: true } })).id;
  });
  afterAll(async () => {
    await prisma.workItem.deleteMany({ where: { projectId: harbor } });
    await prisma.order.deleteMany({ where: { projectId: harbor } });
  });
  it('opens the order for whoever may open it, and 404 for anyone else', async () => {
    const order = { id: orderId };
    for (const who of [rakib, nadia, imran, admin]) {
      const r = await flow(who, `/orders/${order.id}/link`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data).toEqual({ projectId: harbor, orderId: order.id });
    }
    expect((await flow(outsider, `/orders/${order.id}/link`)).status).toBe(404);
    expect((await flow(nadia, `/orders/${randomUUID()}/link`)).status).toBe(404);
  });

  it('asks for login first', async () => {
    const order = { id: orderId };
    expect((await request(app).get(`/api/v1/flow/orders/${order.id}/link`)).status).toBe(401);
  });
});
