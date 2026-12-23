import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-172 / ADR 0036: org structure rules, Position MANAGER, one-step team creation, Lead change, the
// Sales Manager's scope and the flatten dry run. Real database.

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
import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { canAppointHead, canChangeLead, canCreateTeam, salesTeamScope, teamScope } from '../../src/authz/rules';
import type { Actor } from '../../src/authz/types';
import { prisma } from '../../src/lib/prisma';
import { isManager, managedTeamIds, workScope } from '../../src/modules/Work/work.access';
import { buildFlattenPlan, formatFlattenPlan } from '../../scripts/flatten-sales-bdt';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `ORG-${tag}-${name}`, fullName: name, email: `org-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const made: string[] = [];
/** Departments that were closed in the dev database and are opened for the run, then closed again. */
const reopened: string[] = [];
let designationId = '';
let sales = '', bdt = '', ops = '';
let lineA = '', lineB = '', legacyLine = '', legacyTeam = '';
let teamA1 = '', teamB1 = '', salesTeam = '', bdtTeam = '';
let admin: U, viewer: U, lineAMgr: U, lineBMgr: U, salesMgr: U, salesMgr2: U, bdtMgr: U, opsHead: U;
let tlA1: U, devA1: U, tlSales: U, devSales: U, tlBdt: U, legacyHead: U;

const dept = async (kind: 'SALES' | 'OPERATION' | 'BDT') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true, isActive: true } });
  if (found && !found.isActive) {
    await prisma.orgUnit.update({ where: { id: found.id }, data: { isActive: true } });
    reopened.push(found.id);
  }
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.push(id);
  return id;
};
const join = (userId: string, unitId: string, position: 'HEAD' | 'DEPUTY' | 'MEMBER' | 'MANAGER' = 'MEMBER') =>
  prisma.membership.create({ data: { userId, unitId, position } });

const createUnit = (as: U, body: object) => request(app).post('/api/v1/org-units').set(auth(as.id)).send(body);
const createTeam = async (as: U, parentId: string, leadUserId: string, name = `T ${randomUUID().slice(0, 6)}`) => {
  const res = await request(app).post('/api/v1/org-units/teams').set(auth(as.id)).send({ name: `${name} ${tag}`, parentId, leadUserId });
  if (res.status === 201) made.push(res.body.data.id);
  return res;
};
const changeLead = (as: U, teamId: string, userId: string) =>
  request(app).patch(`/api/v1/org-units/${teamId}/lead`).set(auth(as.id)).send({ userId });
const addMember = (as: U, unitId: string, userId: string, position: string) =>
  request(app).post('/api/v1/memberships').set(auth(as.id)).send({ userId, unitId, position, designationId });
const free = () => mk(`Free${randomUUID().slice(0, 6)}`);

const actorOf = async (u: U): Promise<Actor> => {
  const row = await prisma.user.findUniqueOrThrow({
    where: { id: u.id },
    select: { id: true, systemRole: true, accountStatus: true, memberships: { select: { unitId: true, position: true } } },
  });
  return { ...row, deleted: false, toolPermissions: [], isComplaintManager: false } as unknown as Actor;
};
const headOf = async (teamId: string) =>
  (await prisma.membership.findMany({ where: { unitId: teamId, position: 'HEAD' }, select: { userId: true } })).map((m) => m.userId);

beforeAll(async () => {
  [admin, viewer, lineAMgr, lineBMgr, salesMgr, salesMgr2, bdtMgr, opsHead, tlA1, devA1, tlSales, devSales, tlBdt, legacyHead] =
    await Promise.all([
      mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }), mk('LineAMgr'), mk('LineBMgr'),
      mk('SalesMgr'), mk('SalesMgr2'), mk('BdtMgr'), mk('OpsHead'), mk('TlA1'), mk('DevA1'), mk('TlSales'), mk('DevSales'),
      mk('TlBdt'), mk('LegacyHead'),
    ]);
  designationId = (await prisma.designation.create({ data: { name: `Org ${tag}` }, select: { id: true } })).id;
  [sales, bdt, ops] = await Promise.all([dept('SALES'), dept('BDT'), dept('OPERATION')]);
  lineA = await unit('Line A', 'SERVICE_LINE', ops);
  lineB = await unit('Line B', 'SERVICE_LINE', ops);
  teamA1 = await unit('Team A1', 'TEAM', lineA);
  teamB1 = await unit('Team B1', 'TEAM', lineB);
  salesTeam = await unit('Sales Team', 'TEAM', sales);
  bdtTeam = await unit('BDT Team', 'TEAM', bdt);
  // A Sales service line from before ADR 0036, written straight to the database as old data would be.
  legacyLine = await unit('Legacy Sales line', 'SERVICE_LINE', sales);
  legacyTeam = await unit('Legacy Sales team', 'TEAM', legacyLine);
  await Promise.all([
    join(lineAMgr.id, lineA, 'HEAD'),
    join(lineBMgr.id, lineB, 'HEAD'),
    join(salesMgr.id, sales, 'MANAGER'),
    join(bdtMgr.id, bdt, 'MANAGER'),
    join(tlA1.id, teamA1, 'HEAD'),
    join(devA1.id, teamA1),
    join(tlSales.id, salesTeam, 'HEAD'),
    join(devSales.id, salesTeam),
    join(tlBdt.id, bdtTeam, 'HEAD'),
    join(legacyHead.id, legacyLine, 'HEAD'),
  ]);
  // An Operation department Deputy from before ADR 0036 (the dev database already has the Head): kept, but no
  // longer runs team creation or Lead choice.
  await prisma.membership.create({ data: { userId: opsHead.id, unitId: ops, position: 'DEPUTY' } });
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `ORG-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: made } }] } });
  await prisma.membership.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { unitId: { in: made } }] } });
  // Children before parents.
  const units = await prisma.orgUnit.findMany({ where: { id: { in: made } }, select: { id: true, type: true } });
  const order = { TEAM: 0, SERVICE_LINE: 1, DEPARTMENT: 2 } as const;
  for (const u of units.sort((a, b) => order[a.type] - order[b.type])) await prisma.orgUnit.deleteMany({ where: { id: u.id } });
  await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { designationId: null } });
  await prisma.designation.deleteMany({ where: { id: designationId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  if (reopened.length) await prisma.orgUnit.updateMany({ where: { id: { in: reopened } }, data: { isActive: false } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('structure refusals', () => {
  it('puts a sub-department under Operation or Sales (ADR 0081), never under BDT or a sub-department', async () => {
    expect((await createUnit(admin, { type: 'SERVICE_LINE', name: `SL ${tag}`, parentId: bdt })).status).toBe(400);
    expect((await createUnit(admin, { type: 'SERVICE_LINE', name: `SL ${tag}`, parentId: lineA })).status).toBe(400);
    for (const parentId of [ops, sales]) {
      const ok = await createUnit(admin, { type: 'SERVICE_LINE', name: `SL ${tag}`, parentId });
      if (ok.status === 201) made.push(ok.body.data.id);
      expect(ok.status).toBe(201);
    }
  });

  it('refuses a team directly under Operation, under a BDT sub-department, or under a team', async () => {
    const bdtLine = await unit('BDT line', 'SERVICE_LINE', bdt);
    for (const parentId of [ops, bdtLine, teamA1]) {
      const res = await createUnit(admin, { type: 'TEAM', name: `X ${tag}`, parentId });
      if (res.status === 201) made.push(res.body.data.id);
      expect(res.status).toBe(400);
      expect((await createTeam(admin, parentId, (await free()).id)).status).toBe(400);
    }
    const res = await createTeam(admin, ops, (await free()).id);
    expect(res.body.message).toMatch(/sub-department/);
  });

  it('ADR 0081: a team goes under a Sales sub-department', async () => {
    const res = await createUnit(admin, { type: 'TEAM', name: `SalesSub ${tag}`, parentId: legacyLine });
    if (res.status === 201) made.push(res.body.data.id);
    expect(res.status).toBe(201);
  });

  it('allows a team under an Operation sub-department and directly under Sales or BDT', async () => {
    for (const parentId of [lineA, sales, bdt]) expect((await createTeam(admin, parentId, (await free()).id)).status).toBe(201);
  });

  it('ADR 0112: allows MANAGER only on the Sales and BDT departments, one at a time (ADR 0099)', async () => {
    for (const unitId of [ops, lineA, teamA1]) {
      const res = await addMember(admin, unitId, (await free()).id, 'MANAGER');
      expect([res.status, res.body.message]).toEqual([400, 'A Manager can only be set on the Sales or BDT department']);
    }
    // The dev database's own Managers and the ones of this file get their post back, whatever happens.
    const managers = (await prisma.membership.findMany({ where: { unitId: { in: [sales, bdt] }, position: 'MANAGER' }, select: { id: true } })).map((m) => m.id);
    try {
      for (const dept of [sales, bdt]) {
        const second = await free();
        expect((await addMember(admin, dept, (await free()).id, 'MANAGER')).status).toBe(201);
        expect((await addMember(admin, dept, second.id, 'MANAGER')).status).toBe(201);
        expect((await prisma.membership.findMany({ where: { unitId: dept, position: 'MANAGER' }, select: { userId: true } })).map((m) => m.userId)).toEqual([second.id]);
      }
    } finally {
      await prisma.membership.updateMany({ where: { id: { in: managers } }, data: { position: 'MANAGER' } });
      await prisma.membership.updateMany({ where: { unitId: { in: [sales, bdt] }, position: 'MANAGER', id: { notIn: managers } }, data: { position: 'MEMBER' } });
      invalidateOrgTree();
    }
  });

  it('refuses HEAD and DEPUTY on any department', async () => {
    for (const unitId of [sales, bdt, ops]) {
      for (const position of ['HEAD', 'DEPUTY']) expect((await addMember(admin, unitId, (await free()).id, position)).status).toBe(400);
    }
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: devSales.id } });
    expect((await request(app).patch(`/api/v1/memberships/${m.id}`).set(auth(admin.id)).send({ position: 'MANAGER' })).status).toBe(400);
  });

  it('lets only Super Admin set a Manager', async () => {
    for (const as of [salesMgr, bdtMgr, lineAMgr, opsHead, tlSales]) {
      expect((await addMember(as, bdt, (await free()).id, 'MANAGER')).status).toBe(403);
    }
  });
});

describe('create a team in one step', () => {
  it('creates the team, its Lead and the audit rows in one go (Super Admin anywhere)', async () => {
    const lead = await free();
    const res = await createTeam(admin, lineB, lead.id, 'Admin team');
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ type: 'TEAM', parentId: lineB, lead: { userId: lead.id } });
    expect(await headOf(res.body.data.id)).toEqual([lead.id]);
    const logs = await prisma.auditLog.findMany({ where: { actorId: admin.id, OR: [{ entityId: res.body.data.id }, { entityId: res.body.data.lead.membershipId }] } });
    expect(logs.map((l) => `${l.entity}:${l.action}`).sort()).toEqual(['MEMBERSHIP:CREATE', 'ORG_UNIT:CREATE']);
  });

  it('ADR 0102: a Manager makes an empty team, moves a member in and makes them the Lead; a new person as Lead is refused', async () => {
    for (const [as, parentId] of [[lineAMgr, lineA], [salesMgr, sales], [bdtMgr, bdt]] as const) {
      const res = await createTeam(as, parentId, (await free()).id);
      expect([res.status, res.body.message]).toEqual([403, 'Only the Super Admin can add new people. Ask the Super Admin.']);
    }
    const from = (await createTeam(admin, lineA, (await free()).id)).body.data;
    const dev = await free();
    await join(dev.id, from.id);
    invalidateOrgTree();
    const empty = await createUnit(lineAMgr, { type: 'TEAM', name: `Empty ${randomUUID().slice(0, 6)} ${tag}`, parentId: lineA });
    expect(empty.status).toBe(201);
    made.push(empty.body.data.id);
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: dev.id } });
    expect((await request(app).post(`/api/v1/memberships/${m.id}/move`).set(auth(lineAMgr.id)).send({ unitId: empty.body.data.id })).status).toBe(200);
    expect((await changeLead(lineAMgr, empty.body.data.id, dev.id)).status).toBe(200);
    expect(await headOf(empty.body.data.id)).toEqual([dev.id]);
    expect((await createUnit(lineAMgr, { type: 'TEAM', name: `No ${tag}`, parentId: lineB })).status).toBe(403);
  });

  it('refuses Leads, members, the Operation department Deputy and Viewers', async () => {
    for (const as of [tlA1, devA1, tlSales, devSales, opsHead, viewer]) {
      expect((await createTeam(as, lineA, (await free()).id)).status).toBe(403);
      expect((await createTeam(as, sales, (await free()).id)).status).toBe(403);
    }
  });

  it('keeps one unit per person and rolls the team back', async () => {
    const before = await prisma.orgUnit.count({ where: { parentId: sales } });
    const res = await createTeam(admin, sales, devA1.id);
    expect(res.status).toBe(409);
    expect(await prisma.orgUnit.count({ where: { parentId: sales } })).toBe(before);
  });

  it('moves a plain department member (as an invite leaves them) into the new team as its Lead', async () => {
    const invited = await free();
    await prisma.membership.create({ data: { userId: invited.id, unitId: sales, position: 'MEMBER' } });
    invalidateOrgTree();
    const res = await createTeam(admin, sales, invited.id);
    expect(res.status).toBe(201);
    const own = await prisma.membership.findMany({ where: { userId: invited.id }, select: { unitId: true, position: true } });
    expect(own).toEqual([{ unitId: res.body.data.id, position: 'HEAD' }]);
    // A department member elsewhere (another department) still refuses.
    const other = await free();
    await prisma.membership.create({ data: { userId: other.id, unitId: bdt, position: 'MEMBER' } });
    invalidateOrgTree();
    expect((await createTeam(admin, sales, other.id)).status).toBe(409);
    // Change Lead takes a plain department member too.
    const next = await free();
    await prisma.membership.create({ data: { userId: next.id, unitId: sales, position: 'MEMBER' } });
    invalidateOrgTree();
    expect((await changeLead(admin, res.body.data.id, next.id)).status).toBe(200);
    // ADR 0099: on a Sales team the first Lead stays.
    expect(await headOf(res.body.data.id)).toContain(next.id);
  });

  it('adding a plain department member to a team moves them, never two units', async () => {
    const t = (await createTeam(admin, sales, (await free()).id)).body.data;
    const invited = await free();
    await prisma.membership.create({ data: { userId: invited.id, unitId: sales, position: 'MEMBER' } });
    invalidateOrgTree();
    expect((await addMember(admin, t.id, invited.id, 'MEMBER')).status).toBe(201);
    const own = await prisma.membership.findMany({ where: { userId: invited.id }, select: { unitId: true } });
    expect(own).toEqual([{ unitId: t.id }]);
  });

  it('adding someone who is in another team says where they are (409), not "not allowed"', async () => {
    const t = (await createTeam(admin, sales, (await free()).id)).body.data;
    const res = await addMember(admin, t.id, devA1.id, 'MEMBER');
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/is already in .+\. Use "Move to another team" there/);
  });

  it('refuses a blocked or unknown Lead, a duplicate name and a missing Lead', async () => {
    const blocked = await mk(`Blocked${randomUUID().slice(0, 4)}`, { accountStatus: 'BLOCKED' });
    expect((await createTeam(admin, sales, blocked.id)).status).toBe(404);
    expect((await createTeam(admin, sales, randomUUID())).status).toBe(404);
    expect((await createTeam(admin, sales, (await free()).id, 'Sales Team')).status).toBe(409);
    const bad = await request(app).post('/api/v1/org-units/teams').set(auth(admin.id)).send({ name: 'x', parentId: sales });
    expect(bad.status).toBe(400);
  });
});

describe('change the Lead', () => {
  it('Super Admin changes a Lead; the old Lead stays as a member; audited as LEAD_CHANGE', async () => {
    const t = (await createTeam(admin, lineA, (await free()).id)).body.data;
    const next = await free();
    const res = await changeLead(admin, t.id, next.id);
    expect(res.status).toBe(200);
    expect(await headOf(t.id)).toEqual([next.id]);
    const old = await prisma.membership.findFirstOrThrow({ where: { userId: t.lead.userId } });
    expect(old).toMatchObject({ unitId: t.id, position: 'MEMBER' });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: t.id, action: 'LEAD_CHANGE' } });
    expect(log.changes).toEqual({ before: { leadUserId: t.lead.userId }, after: { leadUserId: next.id } });
  });

  it('promotes a member of the team', async () => {
    const t = (await createTeam(admin, bdt, (await free()).id)).body.data;
    const dev = await free();
    await join(dev.id, t.id);
    invalidateOrgTree();
    expect((await changeLead(bdtMgr, t.id, dev.id)).status).toBe(200);
    expect(await headOf(t.id)).toEqual([dev.id]);
  });

  it('a Sales Manager changes Leads in Sales only', async () => {
    const next = await free();
    // ADR 0102: a new person is refused; a member of the team is fine.
    expect((await changeLead(salesMgr, salesTeam, next.id)).status).toBe(403);
    expect(await prisma.membership.count({ where: { userId: next.id } })).toBe(0);
    await join(next.id, salesTeam);
    invalidateOrgTree();
    expect((await changeLead(salesMgr, salesTeam, next.id)).status).toBe(200);
    // ADR 0099: a Sales team keeps its old Lead too.
    expect((await headOf(salesTeam)).sort()).toEqual([tlSales.id, next.id].sort());
    expect((await changeLead(salesMgr, bdtTeam, (await free()).id)).status).toBe(403);
    expect((await changeLead(salesMgr, teamA1, (await free()).id)).status).toBe(403);
  });

  it('an Operation sub-department Manager changes Leads in their own sub-department only', async () => {
    const t = (await createTeam(admin, lineA, (await free()).id)).body.data;
    const dev = await free();
    await join(dev.id, t.id);
    invalidateOrgTree();
    expect((await changeLead(lineAMgr, t.id, (await free()).id)).status).toBe(403);
    expect((await changeLead(lineAMgr, t.id, dev.id)).status).toBe(200);
    expect((await changeLead(lineAMgr, teamB1, (await free()).id)).status).toBe(403);
  });

  it('refuses Leads, members, Viewers and the Operation department Deputy', async () => {
    for (const as of [tlA1, devA1, tlBdt, viewer, opsHead]) {
      expect((await changeLead(as, teamA1, (await free()).id)).status).toBe(403);
      expect((await changeLead(as, bdtTeam, (await free()).id)).status).toBe(403);
    }
    expect(await headOf(teamA1)).toEqual([tlA1.id]);
  });

  it('refuses someone in another unit, the current Lead, and a unit that is not a team', async () => {
    expect((await changeLead(admin, teamA1, devSales.id)).status).toBe(409);
    expect((await changeLead(admin, teamA1, tlA1.id)).status).toBe(400);
    // ADR 0106: an Operation service line takes a Manager here; a department does not.
    const department = (await prisma.orgUnit.findUniqueOrThrow({ where: { id: lineA }, select: { parentId: true } })).parentId!;
    expect((await changeLead(admin, department, (await free()).id)).status).toBe(404);
    expect(await headOf(teamA1)).toEqual([tlA1.id]);
  });
});

describe('a Sales Manager runs every Sales team', () => {
  it('sees all Sales teams through every scope helper, and no BDT or Operation team', async () => {
    invalidateOrgTree();
    const tree = await getOrgTree();
    const actor = await actorOf(salesMgr);
    const salesTeams = [...tree.values()].filter((n) => n.type === 'TEAM' && n.isActive && [salesTeam, legacyTeam].includes(n.id)).map((n) => n.id);
    expect(salesTeams).toHaveLength(2);

    expect(salesTeamScope(actor, tree).all).toBe(true);
    const ts = teamScope(actor, tree);
    for (const id of salesTeams) expect(ts.unitIds.has(id)).toBe(true);
    expect(ts.unitIds.has(bdtTeam)).toBe(false);
    expect(ts.unitIds.has(teamA1)).toBe(false);

    const ws = workScope(actor, tree);
    for (const id of salesTeams) {
      expect(ws.salesTeams.has(id)).toBe(true);
      expect(ws.leads.has(id)).toBe(true);
    }
    expect(ws.opsTeams.size).toBe(0);
    expect(isManager(actor, tree)).toBe(true);
    expect(managedTeamIds(actor, tree)).toEqual(expect.arrayContaining(salesTeams));

    for (const id of salesTeams) expect(canAppointHead(actor, tree, id)).toBe(true);
    expect(canAppointHead(actor, tree, bdtTeam)).toBe(false);
    expect(canCreateTeam(actor, tree, sales)).toBe(true);
    expect(canChangeLead(actor, tree, legacyTeam)).toBe(true);
  });

  it('gets every Sales team on the Team page, with the Lead and add-team flags', async () => {
    const res = await request(app).get('/api/v1/org-units/team').set(auth(salesMgr.id));
    expect(res.status).toBe(200);
    const units = res.body.data.units as { id: string; canChangeLead: boolean; canAddTeam: boolean }[];
    const ids = units.map((u) => u.id);
    expect(ids).toEqual(expect.arrayContaining([sales, salesTeam, legacyTeam]));
    expect(ids).not.toContain(bdtTeam);
    expect(units.find((u) => u.id === salesTeam)!.canChangeLead).toBe(true);
    expect(units.find((u) => u.id === sales)!.canAddTeam).toBe(true);
  });
});

describe('flatten script dry run', () => {
  it('reports the Sales service line team, its Head and the line to close, and writes nothing', async () => {
    const plan = await buildFlattenPlan(prisma);
    expect(plan.teamMoves).toEqual(expect.arrayContaining([expect.objectContaining({ teamId: legacyTeam, fromLineId: legacyLine, toDepartmentId: sales })]));
    expect(plan.managerChanges).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: legacyHead.id, fromUnitId: legacyLine, fromPosition: 'HEAD', toDepartmentId: sales })]),
    );
    expect(plan.linesToClose.map((l) => l.id)).toContain(legacyLine);
    expect(plan.teamMoves.map((t) => t.teamId)).not.toContain(teamA1);
    expect(formatFlattenPlan(plan)).toMatch(/Teams to move directly under their department/);

    const team = await prisma.orgUnit.findUniqueOrThrow({ where: { id: legacyTeam } });
    const line = await prisma.orgUnit.findUniqueOrThrow({ where: { id: legacyLine } });
    const head = await prisma.membership.findFirstOrThrow({ where: { userId: legacyHead.id } });
    expect(team.parentId).toBe(legacyLine);
    expect(line.isActive).toBe(true);
    expect(head).toMatchObject({ unitId: legacyLine, position: 'HEAD' });
  });
});

describe('ADR 0116: Operations Manager from a team', () => {
  const makeManager = (as: U, lineId: string, userId: string, moveFromTeam?: boolean) =>
    request(app).patch(`/api/v1/org-units/${lineId}/lead`).set(auth(as.id)).send({ userId, ...(moveFromTeam === undefined ? {} : { moveFromTeam }) });

  it('says which team the person is in and how to fix it, and offers the move for a plain Operation member', async () => {
    const dev = await free();
    await join(dev.id, teamA1);
    invalidateOrgTree();
    const res = await makeManager(admin, lineB, dev.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/ is a Member of Team A1 .+\. Remove them from that team first, then make them Operations Manager\.$/);
    expect(res.body.code).toBe('MOVE_FROM_TEAM');
  });

  it('moves a plain Operation member up when asked', async () => {
    const dev = await free();
    await join(dev.id, teamA1);
    invalidateOrgTree();
    expect((await makeManager(admin, lineB, dev.id, true)).status).toBe(200);
    const own = await prisma.membership.findMany({ where: { userId: dev.id }, select: { unitId: true, position: true } });
    expect(own).toEqual([{ unitId: lineB, position: 'HEAD' }]);
    const audit = await prisma.auditLog.findFirst({ where: { entity: 'MEMBERSHIP', action: 'DELETE', actorId: admin.id, meta: { path: ['userId'], equals: dev.id } }, select: { meta: true } });
    expect(audit?.meta).toMatchObject({ reason: 'MOVED_UP_TO_MANAGER' });
  });

  it('never moves a team Leader or someone outside Operation, and names their post', async () => {
    const lead = await makeManager(admin, lineB, tlA1.id, true);
    expect(lead.status).toBe(409);
    expect(lead.body.message).toMatch(/ is a Leader of Team A1 .+\. Remove them from that team first/);
    expect(lead.body.code).toBeUndefined();
    const salesDev = await makeManager(admin, lineB, devSales.id, true);
    expect(salesDev.status).toBe(409);
    expect(salesDev.body.code).toBeUndefined();
    expect(await headOf(teamA1)).toEqual([tlA1.id]);
  });

  it('a new person can be added straight to a service line as an Operations Manager', async () => {
    const res = await request(app)
      .post(`/api/v1/teams/${lineB}/members`)
      .set(auth(admin.id))
      .send({ fullName: 'New Ops Manager', employeeId: `ORG-${tag}-NewOpsMgr`, position: 'HEAD' });
    expect(res.status).toBe(201);
    const own = await prisma.membership.findMany({ where: { userId: res.body.data.user.id }, select: { unitId: true, position: true } });
    expect(own).toEqual([{ unitId: lineB, position: 'HEAD' }]);
  });
});
