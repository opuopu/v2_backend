import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-159 / ADR 0033: My Work v2. The brief's scenarios with Code Crafters (Operation: Rakib, Sumaiya, leader
// Imran, manager Mona above) and Sales Team A (Nadia, Tanvir, leader Lina).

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
import { undo } from '../../src/modules/Work/work.actions';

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
// ADR 0045: a row is a project; its oldest and latest waiting items stand for the items in the queue.
const queueIds = async (as: U) =>
  ((await get(as, '/queue')).body.data as { oldestWaiting: { id: string }; latestWaiting: { id: string } }[]).flatMap((r) => [r.oldestWaiting.id, r.latestWaiting.id]);
const myWorkCount = async (as: U) => (await get(as, '/counts')).body.data.myWork as number;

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
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WK-${tag}-` } }, [rakib.id, sumaiya.id]);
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

describe('who sees what', () => {
  it('shows the project to both teams, their leaders and managers, and not to another team', async () => {
    for (const u of [rakib, sumaiya, imran, mona, nadia, lina]) expect((await get(u, `/projects/${harbor}?peek=1`)).status).toBe(200);
    // T-334 / ADR 0071: Tanvir does not hold the profile, so a plain Sales member cannot open the project.
    expect((await get(outsider, `/projects/${harbor}?peek=1`)).status).toBe(404);
    const list = (await get(rakib, '/projects?tab=WIP')).body.data as { id: string }[];
    expect(list.map((p) => p.id)).toContain(harbor);
    expect(list.map((p) => p.id)).not.toContain(other);
  });

  it('puts projects in the tab of their KAM status', async () => {
    const maint = (await get(mona, '/projects?tab=MAINTENANCE')).body.data as { id: string }[];
    expect(maint.map((p) => p.id)).toContain(other);
    expect(maint.map((p) => p.id)).not.toContain(harbor);
  });

  it('lets Super Admin and Viewer read but not act', async () => {
    const v = await view(admin);
    expect(v.readOnly).toBe(true);
    expect((await post(admin, `/projects/${harbor}/quick`, { phrase: 0 })).status).toBe(403);
    expect((await post(viewer, `/projects/${harbor}/quick`, { phrase: 0 })).status).toBe(403);
  });
});

describe('1. client asks for a change', () => {
  let item = '';
  it('Nadia posts a client message that waits as New on the Operation side', async () => {
    const key = `WORK_ATTACHMENT/${nadia.id}/${randomUUID()}-spam.png`;
    const before = await myWorkCount(rakib);
    const salesBefore = await myWorkCount(nadia);
    const res = await post(nadia, `/projects/${harbor}/items`, {
      kind: 'CLIENT_MESSAGE', body: 'Client says receipts land in spam', attachments: [{ key, name: 'spam.png', contentType: 'image/png', size: 1000 }],
    });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Sent to Operation');
    item = res.body.data.itemId;
    // ADR 0054: the reply holds only what the post wrote, not the rebuilt project.
    expect(res.body.data).not.toHaveProperty('project');
    expect(typeof res.body.data.reopened).toBe('boolean');
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0]).toMatchObject({ id: item, status: 'NEW', mine: true, canCancel: true });
    expect(res.body.data.events).toContainEqual(expect.objectContaining({ itemId: item, type: 'POSTED' }));
    const mine = await itemOf(nadia, item);
    expect(mine).toMatchObject({ status: 'NEW', mine: true, openedByReceiver: false, canSetStatus: false, canCancel: true });
    expect(mine.attachments).toHaveLength(1);
    for (const u of [rakib, sumaiya, imran, mona]) expect(await queueIds(u)).toContain(item);
    for (const u of [nadia, tanvir, outsider]) expect(await queueIds(u)).not.toContain(item);
    // ADR 0056: the first message opens the project, so the Open count rises for both sides alike.
    expect(await myWorkCount(rakib)).toBe(before + 1);
    expect(await myWorkCount(nadia)).toBe(salesBefore + 1);
  });

  it('marks it opened when someone on the Operation side opens the project', async () => {
    await view(rakib, harbor, false);
    expect((await itemOf(nadia, item)).openedByReceiver).toBe(true);
  });

  it('Sumaiya acknowledges and owns it; the badge stays (ADR 0056: labels do not count) and it stays in the queue', async () => {
    const before = await myWorkCount(rakib);
    const res = await post(sumaiya, `/items/${item}/status`, { status: 'ACKNOWLEDGED' });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Marked Acknowledged');
    const it1 = res.body.data.items.find((i: { id: string }) => i.id === item);
    expect(it1).toMatchObject({ status: 'ACKNOWLEDGED', owner: { id: sumaiya.id } });
    const log = res.body.data.events.filter((e: { itemId: string; type: string }) => e.itemId === item && e.type === 'STATUS_CHANGED');
    expect(log.at(-1)).toMatchObject({ actor: { fullName: 'Sumaiya', side: 'OPERATION' }, meta: { to: 'ACKNOWLEDGED' } });
    expect(await myWorkCount(rakib)).toBe(before);
    expect(await queueIds(rakib)).toContain(item);
  });

  it('Sales cannot tap the status of its own item', async () => {
    expect((await post(tanvir, `/items/${item}/status`, { status: 'DONE' })).status).toBe(403);
  });

  it('Rakib sees the lock and cannot change it; a quick update changes nothing', async () => {
    expect((await itemOf(rakib, item)).canSetStatus).toBe(false);
    const res = await post(rakib, `/items/${item}/status`, { status: 'DONE' });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('Handled by Sumaiya');
    const count = await myWorkCount(nadia);
    const q = await post(rakib, `/projects/${harbor}/quick`, { phrase: 0 });
    expect(q.status).toBe(200);
    expect((await itemOf(nadia, q.body.data.itemId))).toMatchObject({ kind: 'QUICK_UPDATE', body: 'Working on it, update soon', status: null });
    expect(await myWorkCount(nadia)).toBe(count);
    expect(await queueIds(nadia)).not.toContain(q.body.data.itemId);
    expect((await itemOf(nadia, item)).status).toBe('ACKNOWLEDGED');
  });

  it('Sumaiya marks it Done and it leaves the queue', async () => {
    expect((await post(sumaiya, `/items/${item}/status`, { status: 'DONE' })).status).toBe(200);
    for (const u of [rakib, sumaiya, imran]) expect(await queueIds(u)).not.toContain(item);
  });
});

describe('2. Operation delivers an update', () => {
  let item = '';
  it('lands in the Sales queue as New', async () => {
    const res = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Fixed the SPF record; receipts arrive now', readyToShare: true });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Sent to Sales');
    item = res.body.data.itemId;
    // T-279: the queue is a list, so it shows to the Sales member who holds the profile (Nadia), not to Tanvir.
    expect(await queueIds(nadia)).toContain(item);
    expect(await queueIds(tanvir)).not.toContain(item);
    expect(await queueIds(lina)).toContain(item);
    expect((await itemOf(nadia, item)).readyToShare).toBe(true);
  });

  it('Copy for client marks it Done, and Undo brings it back', async () => {
    const res = await post(nadia, `/items/${item}/status`, { status: 'DONE', copied: true });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Copied for client · marked Done');
    expect(await queueIds(nadia)).not.toContain(item);
    const u = await post(nadia, `/items/${item}/undo`);
    expect(u.status).toBe(200);
    expect((await itemOf(nadia, item))).toMatchObject({ status: 'NEW', owner: null });
    expect(await queueIds(nadia)).toContain(item);
  });

  it('refuses Undo after the window and by someone else', async () => {
    await post(nadia, `/items/${item}/status`, { status: 'DONE', copied: true });
    expect((await post(lina, `/items/${item}/undo`)).status).toBe(409);
    const tree = (await import('../../src/authz/orgTree')).getOrgTree;
    const actorRow = { id: nadia.id, systemRole: 'USER' as const, accountStatus: 'ACTIVE' as const, deleted: false, memberships: [], toolPermissions: [], isComplaintManager: false };
    await expect(undo(actorRow, await tree(), item, new Date(Date.now() + 60_000))).rejects.toThrow();
  });

  it('refuses Copy for client on a client message', async () => {
    const m = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'One more thing' });
    expect((await post(rakib, `/items/${m.body.data.itemId}/status`, { status: 'DONE', copied: true })).status).toBe(400);
  });
});

describe('3. Sales chases an update', () => {
  it('a real post from Operation closes the open request as Done under the poster', async () => {
    const req = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' });
    expect(req.status).toBe(200);
    const id = req.body.data.itemId;
    expect(await queueIds(rakib)).toContain(id);
    await post(rakib, `/items/${id}/status`, { status: 'ACKNOWLEDGED' });
    const news = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'Here is the news' });
    // ADR 0054: the reply carries the closed request and its status event, so the poster's screen shows it at once.
    expect(news.body.data.items).toContainEqual(expect.objectContaining({ id, status: 'DONE' }));
    expect(news.body.data.events).toContainEqual(expect.objectContaining({ itemId: id, type: 'STATUS_CHANGED' }));
    const closed = await itemOf(nadia, id);
    expect(closed).toMatchObject({ status: 'DONE', owner: { id: rakib.id } });
    expect(await queueIds(rakib)).not.toContain(id);
  });

  it('refuses a kind that belongs to the other side', async () => {
    // T-308: Sales may send a plain work update, but not a Draft.
    expect((await post(nadia, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'hello there', updateType: 'DRAFT' })).status).toBe(403);
    expect((await post(rakib, `/projects/${harbor}/items`, { kind: 'CLIENT_WANTS_UPDATE' })).status).toBe(403);
  });

  it('needs 3 characters or a file, and only images and PDFs', async () => {
    expect((await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', body: 'ok' })).status).toBe(400);
    const key = `WORK_ATTACHMENT/${rakib.id}/${randomUUID()}-a.docx`;
    const bad = await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', attachments: [{ key, name: 'a.docx', contentType: 'application/msword', size: 10 }] });
    expect(bad.status).toBe(400);
    const notMine = `WORK_ATTACHMENT/${nadia.id}/${randomUUID()}-a.png`;
    expect((await post(rakib, `/projects/${harbor}/items`, { kind: 'WORK_UPDATE', attachments: [{ key: notMine, name: 'a.png', contentType: 'image/png', size: 10 }] })).status).toBe(400);
  });
});

describe('4. owner is away', () => {
  it('the leader takes over and marks it Done; a plain member cannot take over', async () => {
    const m = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Can we change the colour?' });
    const id = m.body.data.itemId;
    await post(sumaiya, `/items/${id}/status`, { status: 'ACKNOWLEDGED' });
    expect((await post(rakib, `/items/${id}/take-over`)).status).toBe(403);
    expect((await itemOf(imran, id)).canTakeOver).toBe(true);
    const t = await post(imran, `/items/${id}/take-over`);
    expect(t.status).toBe(200);
    expect((await post(imran, `/items/${id}/status`, { status: 'DONE' })).status).toBe(200);
    const events = (await view(nadia)).events.filter((e: { itemId: string }) => e.itemId === id);
    expect(events.find((e: { type: string }) => e.type === 'TOOK_OVER')).toMatchObject({ actor: { fullName: 'Imran' }, meta: { fromName: 'Sumaiya' } });
    expect(events.at(-1)).toMatchObject({ type: 'STATUS_CHANGED', meta: { to: 'DONE' } });
  });

  it('the manager above can take over too', async () => {
    const m = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Another change' });
    const id = m.body.data.itemId;
    await post(rakib, `/items/${id}/status`, { status: 'ACKNOWLEDGED' });
    expect((await post(mona, `/items/${id}/take-over`)).status).toBe(200);
  });
});

describe('cancel', () => {
  it('the sender cancels while New; it leaves the history and the queue', async () => {
    const m = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Oops, wrong project' });
    const id = m.body.data.itemId;
    expect((await post(tanvir, `/items/${id}/cancel`)).status).toBe(403);
    expect((await post(nadia, `/items/${id}/cancel`)).status).toBe(200);
    expect(await itemOf(nadia, id)).toBeUndefined();
    expect(await queueIds(rakib)).not.toContain(id);
  });

  it('ADR 0079: once someone acted, the sender deletes it only within 24 hours', async () => {
    const m = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Keep this one' });
    await post(rakib, `/items/${m.body.data.itemId}/status`, { status: 'ACKNOWLEDGED' });
    await prisma.workItem.update({ where: { id: m.body.data.itemId }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } });
    expect((await post(nadia, `/items/${m.body.data.itemId}/cancel`)).status).toBe(409);
    const n = await post(nadia, `/projects/${harbor}/items`, { kind: 'CLIENT_MESSAGE', body: 'Delete me after the reply' });
    await post(rakib, `/items/${n.body.data.itemId}/status`, { status: 'ACKNOWLEDGED' });
    expect((await post(nadia, `/items/${n.body.data.itemId}/cancel`)).status).toBe(200);
  });
});

describe('the list', () => {
  it('shows the unread dot to the other team and the New badge', async () => {
    await view(nadia, harbor, false);
    await post(rakib, `/projects/${harbor}/items`, { kind: 'ASK_FEEDBACK' });
    const row = ((await get(nadia, '/projects?tab=WIP')).body.data as { id: string; unread: boolean; newCount: number }[]).find((p) => p.id === harbor)!;
    expect(row.unread).toBe(true);
    expect(row.newCount).toBeGreaterThan(0);
    const mine = ((await get(rakib, '/projects?tab=WIP')).body.data as { id: string; lastLine: { byName: string } }[]).find((p) => p.id === harbor)!;
    expect(mine.lastLine.byName).toBe('Rakib');
  });

  it('lists the Open queue one row per project, oldest waiting first', async () => {
    const q = (await get(rakib, '/queue')).body.data as { id: string; project: { id: string }; oldestWaiting: { createdAt: string } }[];
    expect(new Set(q.map((r) => r.project.id)).size).toBe(q.length);
    expect(q.every((r) => r.id === r.project.id)).toBe(true);
    const times = q.map((r) => r.oldestWaiting.createdAt);
    expect([...times].sort()).toEqual(times);
  });

  it('lists the 8 quick updates per side', async () => {
    const p = (await get(rakib, '/quick-phrases')).body.data;
    expect(p.SALES).toHaveLength(8);
    expect(p.OPERATION[2]).toBe('Done, submitting for QC'); // T-325: Submit for QC replaces it
  });
});
