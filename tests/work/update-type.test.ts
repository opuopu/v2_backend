import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-264 / ADR 0059: a work update is an Update, a Draft or a Delivery. Same team set-up as work.test.ts.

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
import { lineText } from '../../src/modules/Work/work.service';
import { noticeText, typedLine } from '../../src/modules/Work/work.notify';

const tag = randomUUID().slice(0, 8);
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

type Item = { id: string; kind: string; updateType: string; status: string | null };
const send = (updateType?: string, body = `Homepage ${updateType ?? 'plain'} ready`) =>
  post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body, ...(updateType ? { updateType } : {}) });
const notices = (itemId: string) =>
  prisma.notification.findMany({ where: { type: 'WORK_ITEM_NEW', payload: { path: ['itemId'], equals: itemId } }, select: { payload: true } });

describe('ADR 0059 · work update type', () => {
  beforeAll(async () => {
    await prisma.project.update({ where: { id: harbor }, data: { name: `Harbor Bites ${tag}` } });
  });

  it('saves each type and returns it in the post reply and the project view', async () => {
    for (const t of ['UPDATE', 'DRAFT', 'DELIVERY']) {
      const res = await send(t);
      expect(res.status).toBe(200);
      const id = res.body.data.itemId as string;
      expect((res.body.data.items as Item[]).find((i) => i.id === id)?.updateType).toBe(t);
      expect(((await view(nadia)).items as Item[]).find((i) => i.id === id)?.updateType).toBe(t);
    }
  });

  it('defaults to UPDATE when no type is sent, and old rows read UPDATE', async () => {
    const res = await send(undefined);
    expect((res.body.data.items as Item[]).find((i) => i.id === res.body.data.itemId)?.updateType).toBe('UPDATE');
    // A row written without the column (as before the migration) reads the default.
    const old = await prisma.$queryRaw<{ updateType: string }[]>`
      INSERT INTO work_items (id, "projectId", kind, "fromSide", body, status, "createdById", "createdAt")
      VALUES (gen_random_uuid(), ${harbor}::uuid, 'WORK_UPDATE', 'OPERATION', 'old row', 'NEW', ${rakib.id}::uuid, '2000-01-01')
      RETURNING "updateType"::text AS "updateType"`;
    expect(old[0].updateType).toBe('UPDATE');
  });

  it('refuses Draft or Delivery on anything but a work update, and an unknown type', async () => {
    expect((await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Client says hi', updateType: 'DRAFT' })).status).toBe(400);
    expect((await post(rakib, `/projects/${harbor}/items`, { kind: 'ASK_FEEDBACK', updateType: 'DELIVERY' })).status).toBe(400);
    expect((await send('FINAL')).status).toBe(400);
    const msg = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Client says hi' });
    expect(msg.status).toBe(200);
    expect((msg.body.data.items as Item[]).find((i) => i.id === msg.body.data.itemId)?.updateType).toBe('UPDATE');
  });

  it('names the type in the notice text; a plain update keeps the old words', async () => {
    const draft = (await send('DRAFT')).body.data.itemId as string;
    const got = await notices(draft);
    expect(got.length).toBeGreaterThan(0);
    expect(got[0].payload).toMatchObject({ text: `Code Crafters ${tag} posted a Draft · Harbor Bites ${tag}`, updateType: 'DRAFT' });
    const delivery = (await send('DELIVERY')).body.data.itemId as string;
    expect((await notices(delivery))[0].payload).toMatchObject({ text: `Code Crafters ${tag} posted a Delivery · Harbor Bites ${tag}` });
    const plain = (await send('UPDATE')).body.data.itemId as string;
    expect((await notices(plain))[0].payload).toMatchObject({ text: `New work update · Harbor Bites ${tag} · from Rakib` });
  });

  it('builds the push line from the team, falling back to the actor', () => {
    expect(typedLine({ projectName: 'Harbor Bites', actorName: 'Rakib', teamName: 'Code Crafters', updateType: 'DRAFT' })).toBe('Code Crafters posted a Draft · Harbor Bites');
    expect(typedLine({ projectName: 'Harbor Bites', actorName: 'Rakib', teamName: null, updateType: 'DELIVERY' })).toBe('Rakib posted a Delivery · Harbor Bites');
    expect(typedLine({ projectName: 'Harbor Bites', actorName: 'Rakib', updateType: 'UPDATE' })).toBeNull();
    expect(noticeText('WORK_ITEM_NEW', { projectName: 'Harbor Bites', actorName: 'Rakib', kind: 'WORK_UPDATE' })).toBe('New work update · Harbor Bites · from Rakib');
  });

  it('puts "Draft:" or "Delivery:" before the sidebar preview', async () => {
    expect(lineText('WORK_UPDATE', 'Homepage v1', 'DRAFT')).toBe('Draft: Homepage v1');
    expect(lineText('WORK_UPDATE', 'All files', 'DELIVERY')).toBe('Delivery: All files');
    expect(lineText('WORK_UPDATE', 'Progress', 'UPDATE')).toBe('Progress');
    await send('DELIVERY', 'Final files attached');
    const row = ((await get(nadia, '/projects?tab=WIP')).body.data as { id: string; lastLine: { text: string } | null }[]).find((p) => p.id === harbor);
    expect(row?.lastLine?.text).toBe('Delivery: Final files attached');
  });

  it('does not change project status, and a Delivery still waits for Sales like any update', async () => {
    const before = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: { status: true } });
    const id = (await send('DELIVERY')).body.data.itemId as string;
    const after = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: { status: true, workOpen: true } });
    expect(after.status).toBe(before.status);
    expect(after.workOpen).toBe(true);
    expect((await itemOf(nadia, id)).status).toBe('NEW');
  });

  it('has no way to change the type after sending', async () => {
    const id = (await send('DRAFT')).body.data.itemId as string;
    // The status route ignores any other field; the type stays.
    await post(nadia, `/items/${id}/status`, { status: 'ACKNOWLEDGED', updateType: 'DELIVERY' });
    expect((await itemOf(nadia, id)).updateType).toBe('DRAFT');
  });
});

describe('ADR 0059 point 8 · menu badge equals the Open tab', () => {
  it('gives every viewer the Open tab number, a Super Admin included', async () => {
    for (const u of [rakib, nadia, mona, admin]) {
      const badge = (await get(u, '/counts')).body.data.myWork as number;
      const tab = (await get(u, '/tab-counts')).body.data.open as number;
      expect(badge).toBe(tab);
    }
    expect((await get(admin, '/counts')).body.data.myWork).toBeGreaterThan(0);
  });
});
