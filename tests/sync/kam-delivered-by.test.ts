import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Needs-a-team §C: the KAM sync reads the main order's Delivered By. No team + a portal team in the sheet: the team is
// given; the same team: nothing; another team: the portal team stays and one sync issue says so, cleared on a match;
// an empty Delivered By never clears a team; case and spaces do not matter. The one-off script's dry run writes nothing.

vi.mock('../../src/lib/prisma', async () => ({
  prisma: (await import('../helpers/db')).createTestPrisma(),
}));
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/modules/Notification/notification.fanout', () => ({ queueFanout: async () => undefined }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import type { PrismaClient } from '../../generated/prisma/client';
import { assignLines, planFromMirror } from '../../scripts/kam-delivered-by';
import { applyMerge, loadRows, planLines, planMerges, strongKey } from '../../scripts/kam-merge-projects';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { findHeaders } from '../../src/lib/google/headers';
import { prisma } from '../../src/lib/prisma';
import { refreshMirror } from '../../src/modules/Sync/kam.mirror';
import { DIFFERS_PREFIX, differsLine, normaliseTeamName } from '../../src/modules/Work/work.deliveredBy';
import { syncOrdersFromTab } from '../../src/modules/Work/work.orderSync';
import { autoImportNew } from '../../src/modules/Work/work.kamImport';

const tag = randomUUID().slice(0, 8);
const TAG = tag.toUpperCase();
const alpha = `db_${tag}_alpha`;
const client = (n: number) => `DB${tag}-${n}`;
const num = (n: number) => `FO${TAG}D${n}`;
const NAME_A = `DB Team A ${tag}`;
const NAME_B = `DB Team B ${tag}`;
const units: string[] = [];
let userId = '';
let sourceId = '';
let line = '';
let teamA = '';
let teamB = '';

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet'];
type R = { order: string; client: string; team?: string; amount?: string };
const row = (r: R) => [r.order, r.team ?? '', 'WIP', '20/12/2026', alpha, r.client, '$500', r.amount ?? '$100', '30/12/2026 18:00', `https://docs.example/${r.order}`];
let tab: string[][] = [];
const headers = findHeaders(HEADER);
const sheet = (...rows: R[]) => {
  tab = [HEADER, ...rows.map(row)];
};
const sync = () => {
  if (!headers.ok) throw new Error('headers');
  return syncOrdersFromTab(sourceId, tab, headers.columns, new Date(), true);
};

/** A KAM thread with one order, as the import makes it; `teamId` null for a Needs-a-team order. */
const thread = async (n: number, teamId: string | null, deliveredBy: string | null = null) => {
  const c = client(n);
  const p = await prisma.project.create({
    data: {
      projectKey: `${c.toLowerCase()}|${alpha}`,
      name: `${c} | ${alpha} | $500`,
      clientUserId: c,
      profileName: alpha,
      sourceId,
      rowHash: 'h',
      teamId,
      serviceLineId: teamId ? line : null,
      deliveredBy,
      status: 'WIP',
      lastSyncedAt: new Date(),
    },
    select: { id: true },
  });
  const o = await prisma.order.create({
    data: { projectId: p.id, orderKey: num(n), orderNumber: num(n), kamStatus: 'WIP', valueCents: BigInt(10000), instructionUrl: `https://docs.example/${num(n)}`, deliveredBy, deliveredByTeamId: teamId, sourceId, sheetRow: 2 },
    select: { id: true },
  });
  await prisma.project.update({ where: { id: p.id }, data: { currentOrderId: o.id } });
  return { projectId: p.id, orderId: o.id, client: c };
};
const orderOf = (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, select: { deliveredByTeamId: true, deliveredBy: true, project: { select: { teamId: true, serviceLineId: true } } } });
const differs = (n: number) => prisma.syncIssue.findMany({ where: { sourceId, orderNumber: num(n), reason: 'BAD_VALUE', detail: { startsWith: DIFFERS_PREFIX } } });

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { employeeId: `DB-${tag}`, fullName: 'Tahmina Akter', email: `db-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  let ops = (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id;
  if (!ops) {
    ops = (await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
    units.push(ops);
  }
  line = (await prisma.orgUnit.create({ data: { name: `Web Design ${tag}`, type: 'SERVICE_LINE', parentId: ops }, select: { id: true } })).id;
  units.push(line);
  teamA = (await prisma.orgUnit.create({ data: { name: NAME_A, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  teamB = (await prisma.orgUnit.create({ data: { name: NAME_B, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(teamA, teamB);
  await prisma.profile.create({ data: { name: alpha } });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `db ${tag}`, createdById: userId },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `DB${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.notification.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ids, ...orderIds] } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.syncIssue.deleteMany({ where: { sourceId } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await prisma.profile.deleteMany({ where: { name: alpha } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userId } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('normaliseTeamName (no database)', () => {
  it('ignores case and extra spaces', () => {
    expect(normaliseTeamName('  FSD   Team 4 ')).toBe(normaliseTeamName('fsd team 4'));
    expect(normaliseTeamName(null)).toBe('');
  });
});

describe('Delivered By from the KAM sheet', () => {
  it('empty, then filled later: the order gets the team through the sheet path; the Why text follows the sheet meanwhile', async () => {
    const t = await thread(1, null);
    sheet({ order: num(1), client: t.client, team: '' });
    await sync();
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: null, project: { teamId: null } });

    sheet({ order: num(1), client: t.client, team: 'Somebody unknown' });
    await sync();
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: null, deliveredBy: 'Somebody unknown' });

    sheet({ order: num(1), client: t.client, team: `${NAME_A} | Rifat` });
    const out = await sync();
    expect(out.teams).toMatchObject({ assigned: 1 });
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamA, deliveredBy: NAME_A, project: { teamId: teamA, serviceLineId: line } });
    const ev = await prisma.workEvent.findFirstOrThrow({ where: { projectId: t.projectId, type: 'TEAM_ASSIGNED' } });
    expect(ev).toMatchObject({ actorId: null, meta: { teamId: teamA, teamName: NAME_A } });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: t.orderId, action: 'UPDATE' } });
    expect(audit).toMatchObject({ actorId: null, meta: { reason: 'team read from the KAM sheet' } });

    // Next run: nothing more.
    expect((await sync()).teams).toMatchObject({ assigned: 0, differs: 0, cleared: 0, text: 0 });
  });

  it('the same team changes nothing', async () => {
    const t = await thread(2, teamA, NAME_A);
    sheet({ order: num(2), client: t.client, team: NAME_A });
    const out = await sync();
    expect(out.teams).toMatchObject({ assigned: 0, differs: 0, cleared: 0, text: 0 });
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamA, project: { teamId: teamA } });
    expect(await differs(2)).toHaveLength(0);
    expect(await prisma.workEvent.count({ where: { projectId: t.projectId, type: { in: ['TEAM_ASSIGNED', 'TEAM_CHANGED'] } } })).toBe(0);
  });

  it('another team: the portal team stays, one sync issue, none again on the next sync, cleared when they match', async () => {
    const t = await thread(3, teamA, NAME_A);
    // A tip row of another team keeps its own rule and raises no "differs" issue.
    sheet({ order: num(3), client: t.client, team: NAME_B }, { order: `${num(3)}_Tip`, client: t.client, team: NAME_B, amount: '$5' });
    expect((await sync()).teams).toMatchObject({ differs: 1 });
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamA, project: { teamId: teamA } });
    const [issue, ...more] = await differs(3);
    expect(more).toHaveLength(0);
    expect(issue).toMatchObject({ resolvedAt: null, detail: differsLine(NAME_B, NAME_A) });
    expect(issue.detail).toBe(`Delivered By in the sheet (${NAME_B}) differs from the portal team (${NAME_A})`);

    expect((await sync()).teams).toMatchObject({ differs: 0 });
    const again = await differs(3);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ id: issue.id, firstSeenAt: issue.firstSeenAt, resolvedAt: null });

    sheet({ order: num(3), client: t.client, team: NAME_A.toUpperCase() });
    expect((await sync()).teams).toMatchObject({ cleared: 1 });
    expect((await differs(3))[0].resolvedAt).not.toBeNull();
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamA });
  });

  it('an empty Delivered By never clears or changes a portal team', async () => {
    const t = await thread(4, teamB, NAME_B);
    sheet({ order: num(4), client: t.client, team: '' });
    await sync();
    sheet({ order: num(4), client: t.client, team: 'not a team at all' });
    await sync();
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamB, deliveredBy: NAME_B, project: { teamId: teamB, serviceLineId: line } });
    expect(await differs(4)).toHaveLength(0);
  });

  it('case and space differences still match', async () => {
    const t = await thread(5, null);
    sheet({ order: num(5), client: t.client, team: `  ${NAME_B.toLowerCase().replace(/ /g, '   ')}  ` });
    await sync();
    expect(await orderOf(t.orderId)).toMatchObject({ deliveredByTeamId: teamB, project: { teamId: teamB } });
  });
});

describe('npm run kam:delivered-by', () => {
  it('the dry run lists the order, client, sheet text and team, and changes nothing', async () => {
    const t = await thread(6, null);
    sheet({ order: num(6), client: t.client, team: NAME_A });
    if (!headers.ok) throw new Error('headers');
    await refreshMirror(prisma, sourceId, tab, headers.columns, new Date());
    const db = prisma as unknown as PrismaClient;
    const before = await orderOf(t.orderId);
    const { steps, teams } = await planFromMirror(db, sourceId);
    const mine = steps.filter((s) => s.order.id === t.orderId);
    expect(mine).toHaveLength(1);
    const lines = assignLines(mine, teams);
    expect(lines[1]).toBe(`- #${num(6)} · ${t.client} · sheet: "${NAME_A}" → ${NAME_A}`);
    expect(await orderOf(t.orderId)).toEqual(before);
    expect(await prisma.workEvent.count({ where: { projectId: t.projectId } })).toBe(0);
  });
});

describe('ADR 0150: a new order with an empty Delivered By and a client + profile the portal has', () => {
  const importNew = () => {
    if (!headers.ok) throw new Error('headers');
    return autoImportNew(new Date(), { source: { id: sourceId, spreadsheetId: 'x', tabName: `db ${tag}` }, rows: tab, headers });
  };
  const projectsOf = (c: string) => prisma.project.findMany({ where: { clientUserId: { equals: c, mode: 'insensitive' } }, select: { id: true, teamId: true } });

  it('rule 1 and 4: joins the project with a team (no order this month needed); a later other team raises a sync issue and the team stays', async () => {
    const t = await thread(20, teamA, NAME_A);
    // The project's own order stays in its row (row 2); the new order is below it.
    sheet({ order: num(20), client: t.client, team: NAME_A }, { order: num(21), client: t.client });
    expect(await importNew()).toMatchObject({ status: 'done', created: 0, joined: 1 });
    const added = await prisma.order.findFirstOrThrow({ where: { orderKey: num(21) }, select: { id: true, projectId: true, deliveredByTeamId: true } });
    expect(added).toMatchObject({ projectId: t.projectId, deliveredByTeamId: teamA });
    expect(await projectsOf(t.client)).toHaveLength(1);

    sheet({ order: num(20), client: t.client, team: NAME_A }, { order: num(21), client: t.client, team: NAME_B });
    expect((await sync()).teams).toMatchObject({ differs: 1 });
    expect(await orderOf(added.id)).toMatchObject({ deliveredByTeamId: teamA, project: { teamId: teamA } });
    expect(await differs(21)).toHaveLength(1);
  });

  it('"Client " and "client" find the same project', async () => {
    const t = await thread(22, teamA, NAME_A);
    sheet({ order: num(22), client: t.client, team: NAME_A }, { order: num(23), client: `  ${t.client.toUpperCase()} ` });
    expect(await importNew()).toMatchObject({ created: 0, joined: 1 });
    expect(await prisma.order.findFirstOrThrow({ where: { orderKey: num(23) }, select: { projectId: true } })).toEqual({ projectId: t.projectId });
  });

  it('rule 3: when the only project has no team, the order gets its own project in Needs a team', async () => {
    const t = await thread(24, null);
    sheet({ order: num(24), client: t.client }, { order: num(25), client: t.client });
    expect(await importNew()).toMatchObject({ created: 1, joined: 0 });
    const all = await projectsOf(t.client);
    expect(all).toHaveLength(2);
    expect(all.every((p) => p.teamId === null)).toBe(true);
  });

  it('rule 2: a Delivered By of another team still gets that team its own project', async () => {
    const t = await thread(26, teamA, NAME_A);
    sheet({ order: num(26), client: t.client, team: NAME_A }, { order: num(27), client: t.client, team: NAME_B });
    expect(await importNew()).toMatchObject({ created: 1, joined: 0 });
    expect((await projectsOf(t.client)).map((p) => p.teamId).sort()).toEqual([teamA, teamB].sort());
  });
});

describe('ADR 0150: kam:merge-projects', () => {
  it('strongKey ignores case, spaces and invisible characters', () => {
    expect(strongKey(' Bob\u200B  Lee |  Web_X ')).toBe(strongKey('bob lee|web_x'));
  });

  it('the dry run lists the pair and changes nothing; apply moves the order into the project with the team and deletes the other', async () => {
    const t = await thread(30, teamA, NAME_A);
    const dup = await prisma.project.create({
      data: { projectKey: `${t.client.toLowerCase()}|${alpha}`, name: `${t.client} | ${alpha} | $300`, clientUserId: t.client, profileName: alpha, sourceId, rowHash: 'h2', status: 'WIP', lastSyncedAt: new Date() },
      select: { id: true },
    });
    const o = await prisma.order.create({
      data: { projectId: dup.id, orderKey: num(31), orderNumber: num(31), kamStatus: 'WIP', valueCents: BigInt(30000), instructionUrl: `https://docs.example/${num(31)}`, sourceId, sheetRow: 3 },
      select: { id: true },
    });
    await prisma.project.update({ where: { id: dup.id }, data: { currentOrderId: o.id } });
    const note = await prisma.workItem.create({ data: { projectId: dup.id, orderId: o.id, kind: 'QUICK_UPDATE', fromSide: 'SALES', body: 'Logo files are in the shared folder', createdById: userId }, select: { id: true } });

    const db = prisma as unknown as PrismaClient;
    const plan = planMerges(await loadRows(db));
    const mine = plan.merges.filter((m) => m.from.id === dup.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ into: { id: t.projectId }, conflicts: [] });
    expect(planLines({ ...plan, merges: mine }).join('\n')).toContain(NAME_A);
    expect(await prisma.project.count({ where: { id: dup.id } })).toBe(1);

    await applyMerge(db, mine[0]);
    expect(await prisma.project.count({ where: { id: dup.id } })).toBe(0);
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { projectId: true, deliveredByTeamId: true } })).toEqual({ projectId: t.projectId, deliveredByTeamId: teamA });
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: note.id }, select: { projectId: true } })).toEqual({ projectId: t.projectId });
    const audit = await prisma.auditLog.findFirst({ where: { entity: 'PROJECT', entityId: dup.id, action: 'DELETE' }, select: { meta: true } });
    expect(audit?.meta).toMatchObject({ mergedInto: t.projectId });
    await prisma.auditLog.deleteMany({ where: { entityId: dup.id } });
    await prisma.workItem.deleteMany({ where: { projectId: t.projectId } });
  });
});
