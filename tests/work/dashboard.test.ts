import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-322: GET /work/dashboard. Who sees which teams, and the four counts on a small fixture. Real database, so
// Super Admin's reply also holds teams of other data; assertions look only at this file's teams.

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
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `DB-${tag}-${name}`, fullName: name, email: `db-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const dash = (as: U) => request(app).get('/api/v1/work/dashboard').set(auth(as.id));

type Team = { teamId: string; teamName: string; side: string; parentName: string | null; openProjects: number; runningIssues: number; manpower: number; unassigned: number; valueCents: number };
type Data = { scope: string; teams: Team[]; totals: Omit<Team, 'teamId' | 'teamName' | 'side' | 'parentName'> };
const dataOf = async (as: U): Promise<Data> => {
  const res = await dash(as);
  expect(res.status).toBe(200);
  return res.body.data as Data;
};
const teamIds = (d: Data) => d.teams.map((t) => t.teamId).sort();
const sorted = (...xs: string[]) => [...xs].sort();
const row = (d: Data, id: string) => d.teams.find((t) => t.teamId === id);

let admin: U, viewer: U, omar: U, sam: U, olive: U, oscar: U, odin: U, sara: U, sid: U, dee: U, ghost: U, blocked: U, pat: U;
const made: string[] = [];
let opsLine = '', o1 = '', o2 = '', oFar = '', oDead = '', s1 = '', s2 = '', p1 = '', p2 = '', sourceId = '', oldSourceId = '', madeSource = false;
const ids = { pA: '', pB: '', pC: '', pD: '', pX: '', pGone: '', pOld: '' };

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string, isActive = true) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId, isActive }, select: { id: true } })).id;
  made.push(id);
  return id;
};
let seq = 0;
const project = (teamId: string | null, status: 'WIP' | 'NRA' | 'DELIVERED' | 'CANCELLED', valueCents: bigint | null = null, profileId: string = p1, over: Record<string, unknown> = {}) => {
  const n = ++seq;
  return prisma.project
    .create({
      data: {
        orderNumber: `DB-${tag}-${n}`, projectKey: `db-${tag}-${n}|prof`, name: `DB-${tag}-${n}`, rowHash: String(n), profileName: `db_${tag}`, profileId, sourceId,
        clientUserId: `DB-${tag}-${n}`, teamId, serviceLineId: teamId ? opsLine : null, status, valueCents, lastSyncedAt: new Date(), ...over,
      },
      select: { id: true },
    })
    .then((p) => p.id);
};
const order = (projectId: string, over: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { projectId, orderKey: `DB-${tag}-${++seq}`, kamStatus: 'WIP', ...over } });
// An issue carries the Operation team of its project, as the autofill sets it.
const issue = (projectId: string, teamId: string | null, status: 'OPEN' | 'WIP' | 'RESOLVED' | 'CANCELLED') =>
  prisma.issueEntry.create({ data: { orderNumber: `DB-${tag}`, projectId, teamId, clientName: 'c', summary: 's', status, serviceLineId: opsLine, createdById: admin.id } });

beforeAll(async () => {
  [admin, viewer, omar, sam, olive, oscar, odin, sara, sid, dee, ghost, blocked, pat] = await Promise.all([
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }), mk('Omar'), mk('Sam'), mk('Olive'), mk('Oscar'), mk('Odin'),
    mk('Sara'), mk('Sid'), mk('Dee'), mk('Ghost', { deletedAt: new Date() }), mk('Blocked', { accountStatus: 'BLOCKED' }), mk('Pat'),
  ]);
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  opsLine = await unit('Ops line', 'SERVICE_LINE', ops);
  const opsLine2 = await unit('Ops line two', 'SERVICE_LINE', ops);
  o1 = await unit('Ops one', 'TEAM', opsLine);
  o2 = await unit('Ops two', 'TEAM', opsLine);
  oDead = await unit('Ops dead', 'TEAM', opsLine, false);
  oFar = await unit('Ops far', 'TEAM', opsLine2);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', sales);
  s1 = await unit('Sales one', 'TEAM', salesLine);
  s2 = await unit('Sales two', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: omar.id, unitId: opsLine, position: 'HEAD' },
      { userId: sam.id, unitId: salesLine, position: 'HEAD' },
      { userId: olive.id, unitId: o1, position: 'HEAD' },
      { userId: oscar.id, unitId: o1 },
      { userId: ghost.id, unitId: o1 },
      { userId: blocked.id, unitId: o1 },
      { userId: odin.id, unitId: o2, position: 'DEPUTY' },
      { userId: sara.id, unitId: s1, position: 'HEAD' },
      { userId: sid.id, unitId: s1 },
      // Dee leads one Operation team and one Sales team.
      { userId: dee.id, unitId: oFar, position: 'HEAD' },
      { userId: dee.id, unitId: s2, position: 'HEAD' },
      // Pat manages the Operation line and is Deputy of the Sales team whose profile owns the projects.
      { userId: pat.id, unitId: opsLine, position: 'DEPUTY' },
      { userId: pat.id, unitId: s1, position: 'DEPUTY' },
    ],
  });
  invalidateOrgTree();
  p1 = (await prisma.profile.create({ data: { name: `db_${tag}`, salesTeamId: s1 }, select: { id: true } })).id;

  p2 = (await prisma.profile.create({ data: { name: `db_${tag}_two`, salesTeamId: s2 }, select: { id: true } })).id;
  // The project list shows only the current tab: use it if there is one, or make one for this run.
  const current = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (current) sourceId = current.id;
  else {
    const month = new Date(Date.UTC(2400 + Math.floor(Math.random() * 500), 0, 1));
    sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName: `db ${tag}`, isCurrent: true, createdById: admin.id }, select: { id: true } })).id;
    madeSource = true;
  }

  const pA = await project(o1, 'WIP', BigInt(150050));
  const pB = await project(o1, 'DELIVERED', BigInt(900000));
  await project(o1, 'CANCELLED', BigInt(70000));
  const pC = await project(null, 'WIP'); // no value
  const pD = await project(o2, 'NRA', BigInt(20025));

  // Another Sales team's project on the same Operation team; delivered, so no count above moves.
  const pX = await project(o1, 'DELIVERED', null, p2);

  // Two open rows no projects list shows: one the sheet dropped, one on an old sheet tab.
  const oldMonth = new Date(Date.UTC(2900 + Math.floor(Math.random() * 500), 0, 1));
  oldSourceId = (await prisma.sheetSource.create({ data: { month: oldMonth, spreadsheetId: 'x', tabName: `db old ${tag}`, isCurrent: false, createdById: admin.id }, select: { id: true } })).id;
  const pGone = await project(null, 'WIP', BigInt(111), p1, { notInSheetAt: new Date() });
  const pOld = await project(o1, 'WIP', BigInt(222), p1, { sourceId: oldSourceId });
  Object.assign(ids, { pA, pB, pC, pD, pX, pGone, pOld });

  await issue(pA, o1, 'OPEN');
  await issue(pA, o1, 'RESOLVED');
  await issue(pA, o1, 'CANCELLED');
  await issue(pD, o2, 'WIP');
  await issue(pB, o1, 'OPEN'); // on a delivered project: the Issues list still shows it

  const ticket = (projectId: string, status: 'OPEN' | 'CLOSED' = 'OPEN', ownerSide: 'OPERATION' | 'SALES' = 'OPERATION') =>
    prisma.ticket.create({ data: { projectId, type: 'CLIENT_WANTS_UPDATE', ownerSide, status, closedAt: status === 'CLOSED' ? new Date() : null } });
  await ticket(pA);
  await ticket(pA);
  await ticket(pA, 'CLOSED');
  await ticket(pA, 'OPEN', 'SALES'); // Sales-side: not on the Ops desk, counted for the Sales team
  await ticket(pC);
  await ticket(pB); // on a delivered project: the Ops desk still lists it
  await ticket(pGone, 'OPEN', 'SALES');
  await ticket(pOld, 'OPEN', 'SALES');

  // ADR 0070 section 6: the Sales Open tickets box counts open threads waiting on Sales. pA and the dropped row wait on
  // Sales; pD waits on Sales but its thread is closed; pC waits on Operation. The Sales-owned tickets above move nothing.
  const turn = async (projectId: string, side: 'SALES' | 'OPERATION', workOpen = true) => {
    await prisma.project.update({ where: { id: projectId }, data: { workOpen } });
    await prisma.threadTurn.create({ data: { projectId, side, since: new Date() } });
  };
  await turn(pA, 'SALES');
  await turn(pGone, 'SALES');
  await turn(pD, 'SALES', false);
  await turn(pC, 'OPERATION'); // no Operation team: counted nowhere
  await turn(pB, 'OPERATION'); // ADR 0070: Ops one's Open tickets box counts its threads waiting on Operation

  await order(pA); // open, nobody on it: counts
  await order(pA, { assigneeId: oscar.id, assignedAt: new Date() }); // assigned
  await order(pA, { opsStage: 'DONE' }); // finished
  await order(pB, { kamStatus: 'DELIVERED' }); // delivered
});

afterAll(async () => {
  const projects = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `DB-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `DB-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.issueEntry.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.ticket.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { id: { in: [p1, p2] } } });
  if (madeSource) await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  if (oldSourceId) await prisma.sheetSource.deleteMany({ where: { id: oldSourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('who sees which teams', () => {
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/work/dashboard')).status).toBe(401);
  });

  it('refuses a plain member, a Viewer and a deleted or blocked account', async () => {
    for (const u of [oscar, sid, viewer]) {
      const res = await dash(u);
      expect(res.status).toBe(403);
      expect(res.body.data).toBeUndefined();
    }
    for (const u of [ghost, blocked]) expect([401, 403]).toContain((await dash(u)).status);
  });

  it('Super Admin sees every active Sales and Operation team', async () => {
    const d = await dataOf(admin);
    expect(d.scope).toBe('ALL');
    expect(teamIds(d)).toEqual(expect.arrayContaining([o1, o2, oFar, s1, s2]));
    expect(row(d, oDead)).toBeUndefined();
    expect(d.teams.every((t) => t.side === 'OPERATION' || t.side === 'SALES')).toBe(true);
    expect(row(d, o1)).toMatchObject({ teamName: `Ops one ${tag}`, side: 'OPERATION', parentName: `Ops line ${tag}` });
    expect(row(d, s1)).toMatchObject({ side: 'SALES', parentName: `Sales line ${tag}` });
    // Operation teams come first.
    const sides = d.teams.map((t) => t.side);
    expect(sides.lastIndexOf('OPERATION')).toBeLessThan(sides.indexOf('SALES'));
  });

  it('an Operation Manager sees only the active teams under their line', async () => {
    const d = await dataOf(omar);
    expect(d.scope).toBe('MANAGER');
    expect(teamIds(d)).toEqual(sorted(o1, o2));
  });

  it('a Sales line lead sees only the Sales teams under their line', async () => {
    const d = await dataOf(sam);
    expect(d.scope).toBe('MANAGER');
    expect(teamIds(d)).toEqual(sorted(s1, s2));
  });

  it('an Operation Team Lead (Head or Deputy) sees only their own team', async () => {
    const d = await dataOf(olive);
    expect(d.scope).toBe('LEAD');
    expect(teamIds(d)).toEqual([o1]);
    expect(teamIds(await dataOf(odin))).toEqual([o2]);
  });

  it('a Sales Team Lead sees only their own team', async () => {
    const d = await dataOf(sara);
    expect(d.scope).toBe('LEAD');
    expect(teamIds(d)).toEqual([s1]);
  });

  it('a Lead of two teams sees both, and a team query parameter widens nothing', async () => {
    expect(teamIds(await dataOf(dee))).toEqual(sorted(oFar, s2));
    const res = await request(app).get(`/api/v1/work/dashboard?teamId=${o1}&team=${o1}`).set(auth(dee.id));
    expect((res.body.data as Data).teams.map((t) => t.teamId).sort()).toEqual(sorted(oFar, s2));
  });
});

describe('counts', () => {
  it('open projects leave out Delivered and Cancelled', async () => {
    const d = await dataOf(admin);
    expect(row(d, o1)?.openProjects).toBe(1);
    expect(row(d, o2)?.openProjects).toBe(1);
    expect(row(d, oFar)?.openProjects).toBe(0);
    // The Sales team has the profile: both Operation projects and the one with no team.
    expect(row(d, s1)?.openProjects).toBe(3);
    expect(row(d, s2)?.openProjects).toBe(0);
  });

  it('running issues leave out Resolved and Cancelled: by the issue\u2019s own team for Operation, by the project\u2019s Sales team for Sales', async () => {
    const d = await dataOf(admin);
    // The open issue of the delivered project counts: the Issues list shows it.
    expect(row(d, o1)?.runningIssues).toBe(2);
    expect(row(d, o2)?.runningIssues).toBe(1);
    // A Sales team counts the issues of its profiles' projects: two on Ops one, one on Ops two.
    expect(row(d, s1)?.runningIssues).toBe(3);
    expect(row(d, s2)?.runningIssues).toBe(0);
  });

  it('manpower counts active members only: no deleted or blocked account', async () => {
    const d = await dataOf(admin);
    expect(row(d, o1)?.manpower).toBe(2);
    expect(row(d, o2)?.manpower).toBe(1);
    expect(row(d, s1)?.manpower).toBe(3);
  });

  it('unassigned: the Ops desk New orders for Operation, open projects with no team for Sales', async () => {
    const d = await dataOf(admin);
    // Like the desk list, the order with no assignee counts whatever its KAM status; the assigned and the finished do not.
    expect(row(d, o1)?.unassigned).toBe(2);
    expect(row(d, o2)?.unassigned).toBe(0);
    expect(row(d, s1)?.unassigned).toBe(1);
  });

  it('ADR 0091: sends no openTickets figure on a team row or the totals', async () => {
    const d = await dataOf(admin);
    for (const t of d.teams) expect(t).not.toHaveProperty('openTickets');
    expect(d.totals).not.toHaveProperty('openTickets');
  });

  it('valueCents sums the open projects in whole cents, a missing value as 0', async () => {
    const d = await dataOf(admin);
    expect(row(d, o1)?.valueCents).toBe(150050);
    expect(row(d, o2)?.valueCents).toBe(20025);
    expect(row(d, s1)?.valueCents).toBe(170075);
    expect(row(d, oFar)?.valueCents).toBe(0);
    for (const t of d.teams) expect(Number.isInteger(t.valueCents)).toBe(true);
    expect(Number.isInteger(d.totals.valueCents)).toBe(true);
  });

  it('totals count a project and a person once', async () => {
    expect((await dataOf(omar)).totals).toEqual({ openProjects: 2, runningIssues: 3, manpower: 3, unassigned: 2, valueCents: 170075 });
    expect((await dataOf(olive)).totals).toEqual({ openProjects: 1, runningIssues: 2, manpower: 2, unassigned: 2, valueCents: 150050 });
    expect((await dataOf(sara)).totals).toEqual({ openProjects: 3, runningIssues: 3, manpower: 3, unassigned: 1, valueCents: 170075 });
    // Dee is the only member of both of her teams.
    expect((await dataOf(dee)).totals).toEqual({ openProjects: 0, runningIssues: 0, manpower: 1, unassigned: 0, valueCents: 0 });
  });

  it('totals are not the sum of the rows: a project shared by a Sales and an Operation team counts once', async () => {
    // A second Super Admin's view is the whole database, so the shared projects are checked on a pair of teams:
    // Pat manages the Operation line and leads the Sales team that owns the same projects.
    const d = await dataOf(pat);
    expect(teamIds(d)).toEqual(sorted(o1, o2, s1));
    const sum = (k: keyof Data['totals']) => d.teams.reduce((n, t) => n + t[k], 0);
    expect(sum('openProjects')).toBe(5);
    expect(sum('valueCents')).toBe(340150);
    // The three running issues sit under their Operation team and under Sales one: once in the total.
    expect(sum('runningIssues')).toBe(6);
    expect(d.totals).toEqual({ openProjects: 3, runningIssues: 3, manpower: 6, unassigned: 3, valueCents: 170075 });
  });

  it('a maintenance project made in the portal (no sheet tab) counts and is listed like any other (ADR 0040)', async () => {
    const id = await project(oFar, 'WIP', null, p2, { sourceId: null, origin: 'PORTAL', status: 'MAINTENANCE' });
    try {
      expect(row(await dataOf(admin), oFar)?.openProjects).toBe(1);
      const listed = await request(app).get('/api/v1/projects?status=MAINTENANCE&limit=100').set(auth(admin.id));
      expect(listed.body.data.map((p: { id: string }) => p.id)).toContain(id);
      const counts = await request(app).get(`/api/v1/projects/counts?teamId=${oFar}`).set(auth(admin.id));
      expect(counts.body.data.MAINTENANCE).toBe(1);
    } finally {
      await prisma.project.delete({ where: { id } });
    }
  });
});

describe('canSeeDashboard on /auth/me/access', () => {
  const flag = async (as: U) => {
    const res = await request(app).get('/api/v1/auth/me/access').set(auth(as.id));
    expect(res.status).toBe(200);
    return res.body.data.capabilities.canSeeDashboard as unknown;
  };

  it('is true for Super Admin, an Operation Lead, an Operation Manager and a Sales Lead', async () => {
    for (const u of [admin, olive, omar, sara, sam]) expect(await flag(u)).toBe(true);
  });

  it('is false for a plain member and a Viewer, and always agrees with the dashboard route', async () => {
    for (const u of [oscar, sid, viewer]) expect(await flag(u)).toBe(false);
    for (const u of [admin, olive, omar, sara, dee, pat, oscar, sid, viewer]) expect(await flag(u)).toBe((await dash(u)).status === 200);
  });
});

describe('the project list behind the boxes', () => {
  const list = async (as: U, query: Record<string, string>) => {
    const res = await request(app).get('/api/v1/projects').query({ search: `DB-${tag}-`, limit: '100', ...query }).set(auth(as.id));
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((p) => p.id).sort();
  };

  it('teamId matches a Sales team through the profile', async () => {
    expect(await list(sara, { teamId: s1 })).toHaveLength(5);
    expect(await list(admin, { teamId: s2 })).toEqual([ids.pX]);
    expect(await list(dee, { teamId: s2 })).toEqual([ids.pX]);
  });

  it('teamId still matches an Operation team', async () => {
    expect(await list(olive, { teamId: o1, status: 'open' })).toEqual([ids.pA]);
    expect(await list(admin, { teamId: o2 })).toEqual([ids.pD]);
  });

  it('status=open leaves out Delivered and Cancelled, like the Open projects box', async () => {
    const d = await dataOf(sara);
    const open = await list(sara, { teamId: s1, status: 'open' });
    expect(open).toEqual(sorted(ids.pA, ids.pC, ids.pD));
    expect(open).toHaveLength(row(d, s1)!.openProjects);
    expect(await list(sara, { teamId: s1, status: 'DELIVERED' })).toEqual([ids.pB]);
  });

  it('operationTeam=none keeps the projects with no Operation team, like the Sales Unassigned box', async () => {
    const d = await dataOf(sara);
    const none = await list(sara, { teamId: s1, operationTeam: 'none', status: 'open' });
    expect(none).toEqual([ids.pC]);
    expect(none).toHaveLength(row(d, s1)!.unassigned);
    const counts = await request(app).get('/api/v1/projects/counts').query({ search: `DB-${tag}-`, teamId: s1, operationTeam: 'none' }).set(auth(sara.id));
    expect(counts.body.data).toMatchObject({ WIP: 1, NRA: 0, DELIVERED: 0, CANCELLED: 0 });
  });

  it('a Sales Lead cannot see another team\u2019s projects through teamId, status or operationTeam', async () => {
    // Sara leads Sales one only; pX belongs to Sales two.
    expect(await list(sara, { teamId: s2 })).toEqual([]);
    expect(await list(sara, { teamId: s2, status: 'open' })).toEqual([]);
    expect(await list(sara, { teamId: o1 })).not.toContain(ids.pX);
    expect(await list(sara, {})).not.toContain(ids.pX);
    // Dee leads Sales two (and an unrelated Operation team): nothing of Sales one.
    expect(await list(dee, { teamId: s1 })).toEqual([]);
    expect(await list(dee, { teamId: s1, status: 'open' })).toEqual([]);
    expect(await list(dee, { teamId: s1, operationTeam: 'none' })).toEqual([]);
    expect(await list(dee, { teamId: o1 })).toEqual([ids.pX]);
    expect(await list(dee, { operationTeam: 'none' })).toEqual([]);
    // A plain member of no team of these projects sees none of them either way.
    expect(await list(odin, { teamId: s1 })).not.toContain(ids.pA);
  });

  it('rejects an unknown status or operationTeam value', async () => {
    for (const q of [{ status: 'closed' }, { operationTeam: 'all' }]) {
      const res = await request(app).get('/api/v1/projects').query(q).set(auth(sara.id));
      expect(res.status).toBe(400);
    }
  });
});

describe('each figure equals the list its box opens', () => {
  const get = (as: U, path: string, query: Record<string, string>) => request(app).get(`/api/v1${path}`).query(query).set(auth(as.id));
  const projectTotal = async (as: U, query: Record<string, string>) => {
    const res = await get(as, '/projects', { limit: '100', ...query });
    expect(res.status).toBe(200);
    const shown = (res.body.data as { id: string }[]).map((p) => p.id);
    // Neither the dropped row nor the old-tab row is in any list.
    expect(shown).not.toContain(ids.pGone);
    expect(shown).not.toContain(ids.pOld);
    return res.body.meta.total as number;
  };
  const issueTotal = async (as: U, teamId: string, key: 'teamId' | 'salesTeamId' = 'teamId') => {
    let n = 0;
    for (const status of ['OPEN', 'WIP', 'DISPUTE']) {
      const res = await get(as, '/issues', { [key]: teamId, status });
      expect(res.status).toBe(200);
      n += res.body.meta.total as number;
    }
    return n;
  };

  it('an Operation team: open projects and running issues', async () => {
    const mine = row(await dataOf(olive), o1)!;
    expect(mine.openProjects).toBe(await projectTotal(olive, { teamId: o1, status: 'open' }));
    const desk = await get(olive, '/work/ops-desk', { teamId: o1 });
    expect(desk.status).toBe(200);
    expect(desk.body.data).not.toHaveProperty('openTickets');
    expect(mine.runningIssues).toBe(await issueTotal(olive, o1));
    // The same through a Manager's and the Super Admin's dashboard.
    for (const u of [omar, admin]) {
      const theirs = row(await dataOf(u), o1)!;
      expect(theirs.openProjects).toBe(await projectTotal(u, { teamId: o1, status: 'open' }));
      expect(theirs.runningIssues).toBe(await issueTotal(u, o1));
    }
  });

  it('a Sales team: open projects, unassigned and running issues', async () => {
    for (const u of [sara, sam, admin]) {
      const mine = row(await dataOf(u), s1)!;
      expect(mine.openProjects).toBe(await projectTotal(u, { teamId: s1, status: 'open' }));
      expect(mine.unassigned).toBe(await projectTotal(u, { teamId: s1, status: 'open', operationTeam: 'none' }));
      const listed = await issueTotal(u, s1, 'salesTeamId');
      expect(listed).toBe(3);
      expect(mine.runningIssues).toBe(listed);
    }
  });

  it('a Sales team\u2019s running issues equal the Issues page with salesTeamId', async () => {
    const mine = row(await dataOf(sara), s1)!;
    const page = await get(sara, '/work/issues', { salesTeamId: s1, filter: 'open' });
    expect(page.status).toBe(200);
    expect(page.body.data.counts.open).toBe(mine.runningIssues);
    expect(page.body.data.items).toHaveLength(mine.runningIssues);
  });

  it('salesTeamId never widens: another Sales team\u2019s lead gets nothing for that id', async () => {
    // Dee leads Sales two (and an unrelated Operation team); the issues belong to Sales one.
    expect(await issueTotal(dee, s1, 'salesTeamId')).toBe(0);
    expect((await get(dee, '/issues', { salesTeamId: s1 })).body.meta.total).toBe(0);
    const page = await get(dee, '/work/issues', { salesTeamId: s1, filter: 'all' });
    expect(page.status).toBe(200);
    expect(page.body.data.items).toEqual([]);
    expect(page.body.data.counts).toEqual({ open: 0, resolved: 0 });
    // Sara leads Sales one: nothing under Sales two's id.
    expect(await issueTotal(sara, s2, 'salesTeamId')).toBe(0);
    expect((await get(sara, '/work/issues', { salesTeamId: s2, filter: 'all' })).body.data.items).toEqual([]);
    // An Operation team's id is no Sales team: empty, not everything.
    expect((await get(admin, '/issues', { salesTeamId: o1 })).body.meta.total).toBe(0);
    expect((await get(sara, '/issues', { salesTeamId: 'nope' })).status).toBe(400);
  });

  it('an Operation team\u2019s Unassigned equals the Ops desk New orders, and opening the desk writes no ticket', async () => {
    const mine = { projectId: { in: Object.values(ids) } };
    const before = await prisma.ticket.count({ where: mine });
    for (const u of [olive, omar, admin]) {
      const desk = await get(u, '/work/ops-desk', { teamId: o1 });
      expect(desk.status).toBe(200);
      const theirs = row(await dataOf(u), o1)!;
      expect(theirs.unassigned).toBe(desk.body.data.newOrders.length);
      expect(theirs.unassigned).toBe(desk.body.data.counts.newOrders);
      expect(theirs.unassigned).toBe(2);
    }
    const two = await get(omar, '/work/ops-desk', { teamId: o2 });
    expect(two.status).toBe(200);
    expect(row(await dataOf(omar), o2)!.unassigned).toBe(two.body.data.newOrders.length);
    expect(await prisma.ticket.count({ where: mine })).toBe(before);
  });

  it('a dropped row and an old-tab row move no figure, though the list can show the dropped one when asked', async () => {
    const d = await dataOf(pat);
    expect(row(d, o1)).toMatchObject({ openProjects: 1, valueCents: 150050 });
    expect(row(d, s1)).toMatchObject({ openProjects: 3, unassigned: 1, valueCents: 170075 });
    // ADR 0070 section 6: the threads waiting on Sales follow the thread, not the sheet row: the dropped row's open
    // thread is in the Sales desk list and My tickets alike (ADR 0091: the dashboard no longer counts them).
    const listed = await get(sara, '/work/sales-desk', { teamId: s1 });
    expect(listed.status).toBe(200);
    expect(listed.body.data.requestsFromOps.length).toBe(2);
    expect(listed.body.data.counts.requestsFromOps).toBe(2);
    expect((listed.body.data.requestsFromOps as { projectId: string }[]).map((r) => r.projectId)).toContain(ids.pGone);
    const mine = await get(sara, '/work/my-tickets', { teamId: s1 });
    expect(mine.status).toBe(200);
    expect(mine.body.data.counts.waitingOnMe).toBe(2);
    const gone = await get(sara, '/projects', { teamId: s1, status: 'open', includeGone: 'true', limit: '100' });
    expect((gone.body.data as { id: string }[]).map((p) => p.id)).toContain(ids.pGone);
    expect(gone.body.meta.total).toBe(row(d, s1)!.openProjects + 1);
  });
});

// ADR 0098: the Super Admin's own dashboard. The point of these tests: a number equals the list it opens.
describe('GET /work/admin-dashboard', () => {
  const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
  type Row = Record<string, number> & { teamId: string };
  const read = async (qs = '') => {
    const res = await get(admin, `/work/admin-dashboard${qs}`);
    expect(res.status).toBe(200);
    return res.body.data as { totals: Record<string, number>; operation: Row[]; sales: Row[]; noOperationTeam: number; noSalesTeam: number };
  };
  const total = async (path: string) => {
    const res = await get(admin, path);
    expect(res.status).toBe(200);
    return res.body.meta.total as number;
  };
  const LISTS: [string, (f: string) => string][] = [
    ['running', (f) => `/projects?status=open&${f}`],
    ['delivered', (f) => `/projects?status=DELIVERED&${f}`],
    ['late', (f) => `/projects?due=late&${f}`],
    ['atRisk', (f) => `/projects?due=soon&${f}`],
    ['waitingOnOps', (f) => `/projects?waiting=ops&${f}`],
    ['waitingOnSales', (f) => `/projects?waiting=sales&${f}`],
    ['openIssues', (f) => `/work/issues?filter=open&page=1&limit=1&${f}`],
  ];

  it('is for Super Admin only', async () => {
    for (const u of [omar, sara, oscar, viewer, pat]) expect((await get(u, '/work/admin-dashboard')).status).toBe(403);
  });

  it('every number of a team equals the list it opens, and one project counts once per side', async () => {
    const hour = 3_600_000;
    await prisma.project.update({ where: { id: ids.pA }, data: { deadlineAt: new Date(Date.now() - hour) } });
    await prisma.project.update({ where: { id: ids.pD }, data: { deadlineAt: new Date(Date.now() + 5 * hour) } });
    await prisma.project.update({ where: { id: ids.pB }, data: { deadlineAt: new Date(Date.now() - hour) } }); // delivered: never late
    const d = await read();
    const one = d.operation.find((r) => r.teamId === o1)!;
    const two = d.operation.find((r) => r.teamId === o2)!;
    const s = d.sales.find((r) => r.teamId === s1)!;
    expect(one).toMatchObject({ running: 1, delivered: 2, late: 1, atRisk: 0, openIssues: 2, waitingOnOps: 1, waitingOnSales: 1 });
    expect(two).toMatchObject({ running: 1, delivered: 0, late: 0, atRisk: 1, openIssues: 1, waitingOnSales: 0 }); // pD waits, but its thread is closed
    expect(s).toMatchObject({ running: 3, delivered: 1, late: 1, atRisk: 1, openIssues: 3, waitingOnOps: 2, waitingOnSales: 1 });
    expect(s.needsSomeone).toBe(1); // the profile is free and a thread waits on Sales
    expect(d.operation.some((r) => r.teamId === oDead)).toBe(false);

    for (const [key, path] of LISTS) {
      expect([key, await total(path(`opsTeamIds=${o1}`))]).toEqual([key, one[key]]);
      expect([key, await total(path(`salesTeamIds=${s1}`))]).toEqual([key, s[key]]);
    }
  });

  it('both filters narrow both tables and the totals', async () => {
    const d = await read(`?opsTeamIds=${o1}&salesTeamIds=${s2}`);
    expect(d.operation.map((r) => r.teamId)).toEqual([o1]);
    expect(d.sales.map((r) => r.teamId)).toEqual([s2]);
    expect(d.totals).toMatchObject({ running: 0, delivered: 1, openIssues: 0, qcWaiting: 0 });
    for (const [key, path] of LISTS) expect([key, await total(path(`opsTeamIds=${o1}&salesTeamIds=${s2}`))]).toEqual([key, d.totals[key]]);
    const ops = await read(`?opsTeamIds=${o1},${o2}`);
    expect(ops.totals.running).toBe(2);
    expect(ops.noOperationTeam).toBe(0);
  });

  it('counts QC by the team of the order', async () => {
    const before = (await read()).operation.find((r) => r.teamId === o2)!.qcWaiting;
    await order(ids.pD, { opsStage: 'QC' });
    const d = await read();
    expect(d.operation.find((r) => r.teamId === o2)!.qcWaiting).toBe(before + 1);
    const list = await get(admin, `/work/qc?teamId=${o2}`);
    expect(list.body.data.orders).toHaveLength(before + 1);
  });

  it('the desk lists take the same two filters, and QC waiting equals the QC list for every mix', async () => {
    await order(ids.pA, { opsStage: 'QC' });
    const mixes = ['', `?opsTeamIds=${o1}`, `?opsTeamIds=${o1},${o2}`, `?salesTeamIds=${s1}`, `?salesTeamIds=${s2}`, `?opsTeamIds=${o1}&salesTeamIds=${s1}`, `?opsTeamIds=${o2}&salesTeamIds=${s2}`];
    for (const qs of mixes) {
      const [d, list, desk] = await Promise.all([read(qs), get(admin, `/work/qc${qs}`), get(admin, `/work/ops-desk${qs}`)]);
      expect([qs, list.body.data.orders.length, desk.body.data.counts.qcWaiting]).toEqual([qs, d.totals.qcWaiting, d.totals.qcWaiting]);
      const [att, board] = await Promise.all([get(admin, `/work/needs-attention${qs}`), get(admin, `/work/board${qs}`)]);
      expect([att.status, board.status]).toEqual([200, 200]);
      expect(desk.body.data.counts.atRisk).toBe(att.body.data.orders.length);
    }
    // A Lead never sees past their own desk, whatever they ask for.
    expect((await get(olive, `/work/qc?opsTeamIds=${o2}`)).status).toBe(403);
    expect((await get(admin, '/work/qc?opsTeamIds=nope')).status).toBe(403);
  });
});
