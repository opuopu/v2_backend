import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-193 / ADR 0041: cursor pages on the My Work lists, Issues and Meetings; tab counts; `since`.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { encodeCursor } from '../../src/lib/cursor';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `WP-${tag}-${name}`, fullName: name, email: `wp-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1/work${path}`).set(auth(as.id));

let rakib: U, nadia: U;
const made: { units: string[]; sources: string[] } = { units: [], sources: [] };
let opsLine = '';
let crafters = '';
let profileB = '';
const itemProjects: string[] = [];
const wipIds: string[] = [];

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

/** Walk every page; returns the ids in order and the number of requests. */
const walk = async (as: U, path: string, pick: (body: { data: unknown }) => { id: string }[] = (b) => b.data as { id: string }[]) => {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(as, `${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(res.status).toBe(200);
    ids.push(...pick(res.body).map((r) => r.id));
    cursor = res.body.meta.nextCursor;
    pages++;
    if (pages > 20) throw new Error('too many pages');
  } while (cursor);
  return { ids, pages };
};

const holdShifts: string[] = [];
const extraUsers: string[] = [];
beforeAll(async () => {
  [rakib, nadia] = await Promise.all([mk('Rakib'), mk('Nadia')]);
  opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Crafters', 'TEAM', opsLine);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  await prisma.membership.createMany({ data: [{ userId: rakib.id, unitId: crafters }, { userId: nadia.id, unitId: teamA }] });
  invalidateOrgTree();
  const profileA = (await prisma.profile.create({ data: { name: `wp_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  profileB = (await prisma.profile.create({ data: { name: `wp_${tag}_b`, salesTeamId: teamA }, select: { id: true } })).id;
  holdShifts.push(await holdProfile(prisma, nadia.id, profileA)); // T-279: Sales members list only held profiles
  holdShifts.push(await holdProfile(prisma, nadia.id, profileB)); // T-279: Sales members list only held profiles
  const sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `wp ${tag}`, createdById: rakib.id },
      select: { id: true },
    })
  ).id;
  made.sources.push(sourceId);

  // 75 WIP projects: 40 with activity (pairs share a time, to test the id tie-break), 35 without. 50 are open.
  // The first 10 use profile B. Three more open projects carry the 75 waiting items.
  const base = Date.UTC(2026, 10, 1);
  const rows = Array.from({ length: 78 }, (_, i) => ({
    orderNumber: `WP-${tag}-${String(i).padStart(3, '0')}`,
    sourceId,
    rowHash: 'h',
    profileName: i < 10 ? `wp_${tag}_b` : `wp_${tag}_a`,
    profileId: i < 10 ? profileB : profileA,
    clientUserId: `Client ${tag} ${i}`,
    name: `P ${tag} ${i}`,
    deliveredBy: 'x',
    teamId: crafters,
    serviceLineId: opsLine,
    status: 'WIP' as const,
    orderDate: new Date('2026-11-01'),
    lastSyncedAt: new Date(),
    workActivityAt: i < 40 || i >= 75 ? new Date(base + Math.floor(i / 2) * 60_000) : null,
    workOpen: i < 50 || i >= 75,
  }));
  await prisma.project.createMany({ data: rows });
  const all = await prisma.project.findMany({ where: { orderNumber: { startsWith: `WP-${tag}-` } }, orderBy: { orderNumber: 'asc' }, select: { id: true } });
  wipIds.push(...all.map((p) => p.id));
  itemProjects.push(...wipIds.slice(75));

  // 75 waiting items on Crafters: 40 New, 35 Acknowledged, with repeated times.
  await prisma.workItem.createMany({
    data: Array.from({ length: 75 }, (_, i) => ({
      projectId: itemProjects[i % 3],
      kind: 'CLIENT_MESSAGE' as const,
      fromSide: 'SALES' as const,
      body: `m${i}`,
      status: i < 40 ? ('NEW' as const) : ('ACKNOWLEDGED' as const),
      createdById: nadia.id,
      createdAt: new Date(base + Math.floor(i / 3) * 1000),
    })),
  });

  // 45 issues (25 open, 20 resolved) and 25 upcoming meetings.
  await prisma.issueEntry.createMany({
    data: Array.from({ length: 45 }, (_, i) => ({
      orderNumber: `WP-${tag}-i${i}`,
      projectId: wipIds[i],
      clientName: 'c',
      summary: `issue ${i}`,
      status: i < 25 ? ('OPEN' as const) : ('RESOLVED' as const),
      serviceLineId: opsLine,
      createdById: nadia.id,
      createdAt: new Date(base + Math.floor(i / 2) * 1000),
    })),
  });
  await prisma.updateMeeting.createMany({
    data: Array.from({ length: 25 }, (_, i) => ({ projectId: wipIds[i], scheduledAt: new Date(Date.now() + 86_400_000 + Math.floor(i / 2) * 60_000), createdById: nadia.id })),
  });
  await linkOpsMembers(prisma, { orderNumber: { startsWith: `WP-${tag}-` } }, [rakib.id]);
});

afterAll(async () => {
  await dropHolds(prisma, [nadia.id], holdShifts);
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: wipIds } } });
  await prisma.issueEntry.deleteMany({ where: { orderNumber: { startsWith: `WP-${tag}-` } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: wipIds } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `WP-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `wp_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: made.sources } } });
  const userIds = [rakib.id, nadia.id, ...extraUsers];
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made.units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('cursor pages', () => {
  it('WIP: 78 projects in pages of 30, latest activity first, no-activity group last, no duplicates or gaps', async () => {
    const first = await get(rakib, '/projects?tab=WIP');
    expect(first.body.data).toHaveLength(30);
    expect(first.body.meta).toMatchObject({ limit: 30 });
    const { ids, pages } = await walk(rakib, '/projects?tab=WIP');
    expect(pages).toBe(3);
    expect(ids).toHaveLength(78);
    expect(new Set(ids).size).toBe(78);
    expect(new Set(ids)).toEqual(new Set(wipIds));
    // The 35 without activity come last.
    const noActivity = new Set(wipIds.slice(40, 75));
    expect(ids.slice(-35).every((id) => noActivity.has(id))).toBe(true);
  });

  it("a filter (Sales profile, ADR 0034) applies across pages", async () => {
    const { ids } = await walk(nadia, `/projects?tab=WIP&profileIds=${profileB}&limit=4`);
    expect(ids).toHaveLength(10);
    expect(new Set(ids)).toEqual(new Set(wipIds.slice(0, 10)));
  });

  it('queue: 75 waiting items fold into 3 project rows with their counts', async () => {
    const { ids } = await walk(rakib, '/queue');
    expect(ids.sort()).toEqual([...itemProjects].sort());
    const rows = (await get(rakib, '/queue')).body.data as { waitingCount: number; newCount: number; oldestWaiting: { createdAt: string } }[];
    expect(rows.reduce((n, r) => n + r.waitingCount, 0)).toBe(75);
    expect(rows.reduce((n, r) => n + r.newCount, 0)).toBe(40);
    const times = rows.map((r) => Date.parse(r.oldestWaiting.createdAt));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('open projects (ADR 0057): all 53 open ones, waiting or not, latest activity first, paged', async () => {
    const { ids, pages } = await walk(rakib, '/open-projects');
    expect(pages).toBe(2);
    expect(new Set(ids)).toEqual(new Set([...wipIds.slice(0, 50), ...wipIds.slice(75)]));
    expect(ids).toHaveLength(53);
    // The 3 projects with waiting items have the latest activity, so they come first.
    expect(new Set(ids.slice(0, 3))).toEqual(new Set(wipIds.slice(75)));
  });

  it('issues: open oldest first then resolved newest first, pages of 20', async () => {
    const pick = (b: { data: unknown }) => (b.data as { items: { id: string }[] }).items;
    const first = await get(rakib, '/issues?filter=all');
    expect(first.body.data.items).toHaveLength(20);
    expect(first.body.data.counts).toEqual({ open: 25, resolved: 20 });
    const { ids, pages } = await walk(rakib, '/issues?filter=all', pick);
    expect(pages).toBe(3);
    expect(new Set(ids).size).toBe(45);
    const rows = await prisma.issueEntry.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, createdAt: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ordered = ids.map((id) => byId.get(id)!);
    expect(ordered.slice(0, 25).every((r) => r.status === 'OPEN')).toBe(true);
    const resolvedTimes = ordered.slice(25).map((r) => r.createdAt.getTime());
    expect([...resolvedTimes].sort((a, b) => b - a)).toEqual(resolvedTimes);
    expect((await walk(rakib, '/issues?filter=open', pick)).ids).toHaveLength(25);
  });

  it('meetings: 25 upcoming in pages of 20', async () => {
    const pick = (b: { data: unknown }) => (b.data as { items: { id: string }[] }).items;
    const { ids, pages } = await walk(rakib, '/meetings?when=upcoming', pick);
    expect(pages).toBe(2);
    expect(new Set(ids).size).toBe(25);
  });

  // T-323: numbered pages on the Issues and Meetings pages.
  it('issues: numbered pages carry meta, keep the order and the filters, and the counts stay whole', async () => {
    const pick = (b: { data: unknown }) => (b.data as { items: { id: string }[] }).items;
    const cursorIds = (await walk(rakib, '/issues?filter=all', pick)).ids;
    const pages = await Promise.all([1, 2, 3, 4].map((n) => get(rakib, `/issues?filter=all&page=${n}`)));
    expect(pages.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(pages[0].body.meta).toEqual({ page: 1, limit: 20, total: 45, totalPage: 3 });
    expect(pages[2].body.meta).toEqual({ page: 3, limit: 20, total: 45, totalPage: 3 });
    expect(pages.map((r) => r.body.data.items.length)).toEqual([20, 20, 5, 0]);
    // Same rows in the same order as the cursor pages; page 2 crosses from open to resolved.
    expect(pages.flatMap((r) => pick(r.body).map((i) => i.id))).toEqual(cursorIds);
    for (const r of pages) expect(r.body.data.counts).toEqual({ open: 25, resolved: 20 });

    const open2 = await get(rakib, '/issues?filter=open&page=2&limit=10');
    expect(open2.body.meta).toEqual({ page: 2, limit: 10, total: 25, totalPage: 3 });
    expect(pick(open2.body).map((i) => i.id)).toEqual(cursorIds.slice(10, 20));
    expect(open2.body.data.counts).toEqual({ open: 25, resolved: 20 });
    const resolved = await get(rakib, '/issues?filter=resolved&page=1&limit=100');
    expect(resolved.body.meta).toEqual({ page: 1, limit: 100, total: 20, totalPage: 1 });
    expect(pick(resolved.body).map((i) => i.id)).toEqual(cursorIds.slice(25));

    // projectId and teamIds still narrow rows, total and counts.
    const one = await get(rakib, `/issues?filter=all&page=1&projectId=${wipIds[30]}`);
    expect(one.body.meta).toEqual({ page: 1, limit: 20, total: 1, totalPage: 1 });
    expect(one.body.data.counts).toEqual({ open: 0, resolved: 1 });
    const team = await get(rakib, `/issues?filter=all&page=1&teamIds=${crafters}`);
    expect(team.body.meta.total).toBe(45);
    // A Sales team id that is not the projects' Sales team gives nothing.
    const none = await get(rakib, `/issues?filter=all&page=1&salesTeamId=${crafters}`);
    expect(none.body.meta).toEqual({ page: 1, limit: 20, total: 0, totalPage: 0 });
    expect(none.body.data.items).toEqual([]);
  });

  it('meetings: numbered pages carry meta and the upcoming / past filter', async () => {
    const pick = (b: { data: unknown }) => (b.data as { items: { id: string }[] }).items;
    const cursorIds = (await walk(rakib, '/meetings?when=upcoming', pick)).ids;
    const first = await get(rakib, '/meetings?when=upcoming&page=1');
    const second = await get(rakib, '/meetings?when=upcoming&page=2');
    expect(first.body.meta).toEqual({ page: 1, limit: 20, total: 25, totalPage: 2 });
    expect(second.body.meta).toEqual({ page: 2, limit: 20, total: 25, totalPage: 2 });
    expect([...pick(first.body), ...pick(second.body)].map((m) => m.id)).toEqual(cursorIds);
    expect(second.body.data.counts).toEqual({ upcoming: 25, past: 0 });
    const past = await get(rakib, '/meetings?when=past&page=1');
    expect(past.body.meta).toEqual({ page: 1, limit: 20, total: 0, totalPage: 0 });
    expect(past.body.data.items).toEqual([]);
    expect(past.body.data.counts).toEqual({ upcoming: 25, past: 0 });
    const small = await get(rakib, `/meetings?when=upcoming&page=3&limit=10&teamIds=${crafters}`);
    expect(small.body.meta).toEqual({ page: 3, limit: 10, total: 25, totalPage: 3 });
    expect(pick(small.body).map((m) => m.id)).toEqual(cursorIds.slice(20));
  });

  it('numbered pages: 100 rows at most, a bad page answers 400, and visibility does not widen', async () => {
    expect((await get(rakib, '/issues?filter=all&page=1&limit=100')).body.data.items).toHaveLength(45);
    for (const path of ['/issues?page=1&limit=101', '/meetings?page=1&limit=101', '/issues?page=0', '/meetings?page=abc', '/issues?page=1&limit=0']) {
      expect((await get(rakib, path)).status).toBe(400);
    }
    // Without `page` the cursor pages keep their own limit.
    expect((await get(rakib, '/issues?limit=21')).status).toBe(400);
    // Someone with no team sees nothing, on any page.
    const outsider = await mk('Outsider');
    extraUsers.push(outsider.id);
    for (const path of ['/issues?filter=all&page=1', '/issues?filter=all&page=2', '/meetings?when=upcoming&page=1']) {
      const res = await get(outsider, path);
      expect(res.status).toBe(200);
      expect(res.body.data.items).toEqual([]);
      expect(res.body.meta.total).toBe(0);
    }
  });

  it('a bad cursor answers 400; a limit over the max answers 400', async () => {
    expect((await get(rakib, '/projects?tab=WIP&cursor=not-a-cursor')).status).toBe(400);
    expect((await get(rakib, `/queue?cursor=${encodeCursor({ p: 0, t: 'x' as never, id: 'a' })}`)).status).toBe(400);
    expect((await get(rakib, '/projects?tab=WIP&limit=31')).status).toBe(400);
  });

  it('since: only rows changed after the time, with the changed ids', async () => {
    const t = new Date();
    await new Promise((r) => setTimeout(r, 5));
    await prisma.project.updateMany({ where: { id: { in: [wipIds[60], wipIds[61]] } }, data: { workActivityAt: new Date() } });
    const res = await get(rakib, `/projects?tab=WIP&since=${t.toISOString()}`);
    expect(res.status).toBe(200);
    expect(new Set(res.body.data.map((p: { id: string }) => p.id))).toEqual(new Set([wipIds[60], wipIds[61]]));
    expect(res.body.meta.nextCursor).toBeNull();
    expect(res.body.meta.changedIds).toEqual(expect.arrayContaining([wipIds[60], wipIds[61]]));
    const q = await get(rakib, `/queue?since=${t.toISOString()}`);
    expect(q.body.data).toHaveLength(0);
  });

  it('tab counts are full totals and follow the filters', async () => {
    const res = await get(rakib, '/tab-counts');
    // 2 of the no-activity projects got activity in the test above; counts do not depend on that.
    // ADR 0056: open = every open project, no waiting split.
    expect(res.body.data).toEqual({ open: 3 + 50, wip: 78, maintenance: 0, delivered: 0 });
    const narrowed = await get(nadia, `/tab-counts?profileIds=${profileB}`);
    expect(narrowed.body.data).toMatchObject({ wip: 10, open: 10 });
  });
});
