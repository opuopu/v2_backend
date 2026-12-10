import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-194 / ADR 0041: the project history in pages, around an item, changes since, the log in pages, search.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dropHolds, holdProfile } from '../helpers/hold';
import { linkOpsMembers } from '../helpers/opsLink';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WH-${tag}-${name}`, fullName: name, email: `wh-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));

let rakib: U, nadia: U, outsider: U;
const holdShifts: string[] = [];
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let projectId = '';
const itemIds: string[] = []; // oldest first
let cancelledId = '';
let totalEvents = 0;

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

type Page = { items: { id: string }[]; events: { id: string }[]; hasOlder: boolean; olderCursor: string | null; hasNewer: boolean; newerCursor: string | null };

beforeAll(async () => {
  [rakib, nadia, outsider] = await Promise.all([mk('Rakib'), mk('Nadia'), mk('Outsider')]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  const crafters = await unit('Crafters', 'TEAM', opsLine);
  const otherOps = await unit('Other', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({ data: [{ userId: rakib.id, unitId: crafters }, { userId: nadia.id, unitId: teamA }, { userId: outsider.id, unitId: otherOps }] });
  invalidateOrgTree();
  const profile = (await prisma.profile.create({ data: { name: `wh_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  // T-334 / ADR 0071 §6: a Sales member posts only on the profiles they hold now; Nadia holds this one.
  holdShifts.push(await holdProfile(prisma, nadia.id, profile));
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wh ${tag}`, createdById: rakib.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);
  const common = { sourceId, rowHash: 'h', profileName: `wh_${tag}_a`, profileId: profile, deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP' as const, orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() };
  projectId = (await prisma.project.create({ data: { ...common, orderNumber: `WH-${tag}-main`, clientUserId: `Main ${tag}`, name: `Main ${tag}`, workOpen: true }, select: { id: true } })).id;
  // 25 more projects whose name starts with "Findme" for search, plus the main one that only contains the text.
  await prisma.project.createMany({
    data: Array.from({ length: 25 }, (_, i) => ({ ...common, orderNumber: `WH-${tag}-s${i}`, clientUserId: `c ${tag} ${i}`, name: `Findme${tag} ${i}`, workActivityAt: i < 12 ? new Date(Date.UTC(2026, 10, 1, 0, i)) : null })),
  });
  await prisma.project.update({ where: { id: projectId }, data: { name: `Main x Findme${tag}` } });

  // 200 items a second apart, each with a POSTED event; one cancelled item in the middle; a project note every
  // 15 items, plus one before the first item and one after the last.
  const base = Date.UTC(2026, 10, 2);
  await prisma.workItem.createMany({
    data: Array.from({ length: 201 }, (_, i) => ({
      projectId,
      kind: 'CLIENT_MESSAGE' as const,
      fromSide: 'SALES' as const,
      body: `m${i}`,
      status: 'NEW' as const,
      createdById: nadia.id,
      createdAt: new Date(base + i * 1000),
      cancelledAt: i === 100 ? new Date(base + i * 1000 + 10) : null,
    })),
  });
  const rows = await prisma.workItem.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' }, select: { id: true, createdAt: true, cancelledAt: true } });
  cancelledId = rows[100].id;
  itemIds.push(...rows.filter((r) => !r.cancelledAt).map((r) => r.id));
  const events = [
    { projectId, type: 'KAM_STATUS' as const, createdAt: new Date(base - 5000) },
    ...rows.map((r) => ({ projectId, itemId: r.id, type: 'POSTED' as const, actorId: nadia.id, createdAt: r.createdAt })),
    { projectId, itemId: cancelledId, type: 'CANCELLED' as const, actorId: nadia.id, createdAt: new Date(base + 100 * 1000 + 10) },
    ...Array.from({ length: 14 }, (_, k) => ({ projectId, type: 'AMOUNT_ADDED' as const, createdAt: new Date(base + (k * 15 + 7) * 1000 + 500) })),
    { projectId, type: 'CLOSED' as const, createdAt: new Date(base + 300 * 1000) },
  ];
  await prisma.workEvent.createMany({ data: events });
  totalEvents = events.length;
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WH-${tag}-` } }, [rakib.id]);
});

afterAll(async () => {
  const ids = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `WH-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const userIds = [rakib.id, nadia.id, outsider.id];
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wh_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('history pages', () => {
  it('opening gives the latest 20; walking "before" reaches all 200 items and every event exactly once', async () => {
    const first = await get(rakib, `/projects/${projectId}`);
    expect(first.status).toBe(200);
    const view = first.body.data as Page & { lastEventId: string };
    expect(view.items.map((i) => i.id)).toEqual(itemIds.slice(-20));
    expect(view.hasOlder).toBe(true);
    expect(view.hasNewer).toBe(false);

    const items = [...view.items.map((i) => i.id)];
    const events = [...view.events.map((e) => e.id)];
    let cursor = view.olderCursor;
    let pages = 1;
    while (cursor) {
      const res = await get(rakib, `/projects/${projectId}/history?before=${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(200);
      const page = res.body.data as Page;
      expect(page.items.length).toBeLessThanOrEqual(20);
      items.unshift(...page.items.map((i) => i.id));
      events.push(...page.events.map((e) => e.id));
      cursor = page.olderCursor;
      pages++;
    }
    expect(pages).toBe(10);
    expect(items).toEqual(itemIds);
    expect(new Set(events).size).toBe(events.length);
    expect(events).toHaveLength(totalEvents);
  });

  it('around an item: 10 before, the item, 10 after, and "after" walks to the newest', async () => {
    const target = itemIds[50];
    const res = await get(rakib, `/projects/${projectId}/history?around=${target}`);
    const page = res.body.data as Page;
    expect(page.items.map((i) => i.id)).toEqual(itemIds.slice(40, 61));
    expect(page.hasOlder && page.hasNewer).toBe(true);
    const seen = [...page.items.map((i) => i.id)];
    let cursor = page.newerCursor;
    while (cursor) {
      const next = (await get(rakib, `/projects/${projectId}/history?after=${encodeURIComponent(cursor)}`)).body.data as Page;
      seen.push(...next.items.map((i) => i.id));
      cursor = next.newerCursor;
    }
    expect(seen).toEqual(itemIds.slice(40));
  });

  it('around a cancelled item, an item of another project or a bad cursor answers 404 / 400', async () => {
    expect((await get(rakib, `/projects/${projectId}/history?around=${cancelledId}`)).status).toBe(404);
    expect((await get(rakib, `/projects/${projectId}/history?around=${randomUUID()}`)).status).toBe(404);
    expect((await get(rakib, `/projects/${projectId}/history?before=bad`)).status).toBe(400);
  });

  it('someone outside the project gets 404 on every new route', async () => {
    for (const path of ['history', 'changes?sinceEventId=0', 'log']) expect((await get(outsider, `/projects/${projectId}/${path}`)).status).toBe(404);
  });

  it('changes: only newer events and the items they touch; read=1 marks the project read', async () => {
    const view = (await get(rakib, `/projects/${projectId}?peek=1`)).body.data as { lastEventId: string };
    const none = (await get(rakib, `/projects/${projectId}/changes?sinceEventId=${view.lastEventId}`)).body.data;
    expect(none.events).toHaveLength(0);
    expect(none.lastEventId).toBe(view.lastEventId);

    const posted = await request(app).post(`/api/v1/work/projects/${projectId}/items`).set(auth(nadia.id)).send({ kind: 'CLIENT_MESSAGE', body: 'One more thing' });
    expect(posted.status).toBe(200);
    const newId = posted.body.data.itemId as string;
    await prisma.workProjectRead.deleteMany({ where: { userId: rakib.id, projectId } });
    const got = (await get(rakib, `/projects/${projectId}/changes?sinceEventId=${view.lastEventId}`)).body.data;
    expect(got.items.map((i: { id: string }) => i.id)).toEqual([newId]);
    expect(got.events.length).toBeGreaterThan(0);
    expect(got.events.every((e: { id: string }) => BigInt(e.id) > BigInt(view.lastEventId))).toBe(true);
    expect(got.hasMore).toBe(false);
    expect(await prisma.workProjectRead.count({ where: { userId: rakib.id, projectId } })).toBe(0);
    await get(rakib, `/projects/${projectId}/changes?sinceEventId=${view.lastEventId}&read=1`);
    expect(await prisma.workProjectRead.count({ where: { userId: rakib.id, projectId } })).toBe(1);
    expect((await get(rakib, `/projects/${projectId}/changes?sinceEventId=abc`)).status).toBe(400);
  });

  it('log: newest first, pages of 50, every event once', async () => {
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(rakib, `/projects/${projectId}/log${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(res.body.data.events.length).toBeLessThanOrEqual(50);
      ids.push(...res.body.data.events.map((e: { id: string }) => e.id));
      cursor = res.body.meta.nextCursor;
      pages++;
    } while (cursor);
    const count = await prisma.workEvent.count({ where: { projectId } });
    expect(ids).toHaveLength(count);
    expect(new Set(ids).size).toBe(count);
    expect([...ids].sort((a, b) => Number(BigInt(b) - BigInt(a)))).toEqual(ids);
    expect(pages).toBe(Math.ceil(count / 50));
  });

  it('search: pages of 20, starts-with matches first, only visible projects', async () => {
    const term = `findme${tag}`;
    const first = await get(rakib, `/search?q=${term}`);
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(20);
    expect(first.body.data[0]).toMatchObject({ tab: 'WIP' });
    const second = await get(rakib, `/search?q=${term}&cursor=${encodeURIComponent(first.body.meta.nextCursor)}`);
    const all = [...first.body.data, ...second.body.data].map((p: { id: string }) => p.id);
    expect(all).toHaveLength(26);
    expect(new Set(all).size).toBe(26);
    expect(all[all.length - 1]).toBe(projectId); // contains, not starts with: last
    expect(second.body.meta.nextCursor).toBeNull();
    expect((await get(outsider, `/search?q=${term}`)).body.data).toHaveLength(0);
    expect((await get(rakib, '/search?q=')).status).toBe(400);
  });
});
