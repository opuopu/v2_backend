import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up, part 4: the Super Admin dashboard counts a project for each of its Operation teams and once in
// the totals; the Lead of an extra team may remove thread followers and work on the order; a turn escalation for an
// assignee from an extra team goes to that team's Lead. Real database; assertions look only at this file's teams.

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
import type { Actor } from '../../src/authz/types';
import { mayWorkOnOrder } from '../../src/modules/Flow/flow.files';
import { turnOwnersOf } from '../../src/modules/Work/work.turn';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `MC-${tag}-${name}`, fullName: name, email: `mc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const DAY = 24 * 3600_000;
const made: string[] = [];
let admin: U, leadA: U, leadB: U, devB: U, devA: U, keeper: U, outsider: U;
let line = '', teamA = '', teamB = '', profileId = '', sourceId = '', madeSource = false;

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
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
let seq = 0;
const project = (teamId: string, valueCents: bigint) => {
  const n = ++seq;
  return prisma.project
    .create({
      data: {
        orderNumber: `MC-${tag}-${n}`, projectKey: `mc-${tag}-${n}|prof`, name: `MC-${tag}-${n}`, rowHash: String(n), profileName: `mc_${tag}`, profileId, sourceId,
        clientUserId: `MC-${tag}-${n}`, teamId, serviceLineId: line, status: 'WIP', valueCents, workOpen: true, lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
    .then((p) => p.id);
};
const order = (projectId: string, teamId: string, over: Record<string, unknown>) =>
  prisma.order.create({
    data: { projectId, orderKey: `MC-${tag}-${++seq}`, kamStatus: 'WIP', deliveredByTeamId: teamId, priority: 'MEDIUM', lastLogAt: new Date(), ...over },
    select: { id: true },
  });

let sharedId = '', sharedOrder = '';

const actorOf = async (u: U): Promise<Actor> => {
  const r = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { id: true, systemRole: true, accountStatus: true, profileAccess: true, memberships: { select: { unitId: true, position: true } } } });
  return { id: r.id, systemRole: r.systemRole, accountStatus: r.accountStatus, deleted: false, memberships: r.memberships, toolPermissions: [], isComplaintManager: false, profileAccess: r.profileAccess } as Actor;
};

beforeAll(async () => {
  [admin, leadA, leadB, devA, devB, keeper, outsider] = await Promise.all([
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Farhana'), mk('Tanvir'), mk('Rakib'), mk('Nusrat'), mk('Sumaiya'), mk('Arif'),
  ]);
  line = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  teamA = await unit('Team Astra', 'TEAM', line);
  teamB = await unit('Tech Squad', 'TEAM', line);
  const salesTeam = await unit('Sales team', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: devA.id, unitId: teamA, position: 'MEMBER' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: devB.id, unitId: teamB, position: 'MEMBER' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `mc_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  const current = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
  if (current) sourceId = current.id;
  else {
    const month = new Date(Date.UTC(2400 + Math.floor(Math.random() * 500), 0, 1));
    sourceId = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName: `mc ${tag}`, isCurrent: true, createdById: admin.id }, select: { id: true } })).id;
    madeSource = true;
  }
  // Shared: main team Astra, extra team Tech Squad, one open order assigned to a Tech Squad member.
  sharedId = await project(teamA, BigInt(50000));
  await prisma.projectExtraTeam.create({ data: { projectId: sharedId, teamId: teamB } });
  sharedOrder = (await order(sharedId, teamA, { opsStage: 'IN_PROGRESS', assigneeId: devB.id, deadlineAt: new Date(Date.now() + 3 * DAY) })).id;
  await prisma.project.update({ where: { id: sharedId }, data: { currentOrderId: sharedOrder } });
  await prisma.projectFollower.create({ data: { projectId: sharedId, userId: keeper.id, fromTeamId: teamA } });
  await project(teamA, BigInt(10000));
});

afterAll(async () => {
  const projects = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `MC-${tag}-` } }, select: { id: true } })).map((p) => p.id);
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `MC-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.workEvent.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: projects } } });
  await prisma.projectFollower.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.updateMany({ where: { id: { in: projects } }, data: { currentOrderId: null } });
  await prisma.order.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  if (madeSource) await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...made].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

type Counts = { running: number };
type AdminDash = { totals: Counts; operation: (Counts & { teamId: string })[] };

describe('Super Admin dashboard (GET /work/admin-dashboard)', () => {
  const get = async (q: string): Promise<AdminDash> => {
    const res = await request(app).get(`/api/v1/work/admin-dashboard${q}`).set(auth(admin.id));
    expect(res.status).toBe(200);
    return res.body.data as AdminDash;
  };
  it('counts the shared project for both teams and once in the totals', async () => {
    const d = await get(`?opsTeamIds=${teamA},${teamB}`);
    const row = (id: string) => d.operation.find((r) => r.teamId === id);
    expect(row(teamA)?.running).toBe(2);
    expect(row(teamB)?.running).toBe(1);
    expect(d.totals.running).toBe(2);
  });
  it('the Operation filter on the extra team alone finds the shared project', async () => {
    const d = await get(`?opsTeamIds=${teamB}`);
    expect(d.operation.map((r) => r.teamId)).toEqual([teamB]);
    expect(d.operation[0].running).toBe(1);
    expect(d.totals.running).toBe(1);
  });
});

describe('order work and turn escalations', () => {
  it("the extra team's Lead may work on the order; a plain member of either team who is not the assignee may not", async () => {
    const tree = await getOrgTree();
    const o = await prisma.order.findUniqueOrThrow({ where: { id: sharedOrder }, select: { assigneeId: true, deliveredByTeamId: true, deliveredBy: true, project: { select: { teamId: true, category: true, extraTeams: { select: { teamId: true } } } } } });
    expect(await mayWorkOnOrder(await actorOf(leadA), tree, o)).toBe(true);
    expect(await mayWorkOnOrder(await actorOf(leadB), tree, o)).toBe(true);
    expect(await mayWorkOnOrder(await actorOf(devA), tree, o)).toBe(false);
    expect(await mayWorkOnOrder(await actorOf(outsider), tree, o)).toBe(false);
  });

  it("an Operation turn escalates to the Lead of the assignee's team", async () => {
    const turn = (assigneeId: string | null) => ({
      projectId: sharedId,
      side: 'OPERATION',
      project: { teamId: teamA, profileId: null, profile: null, currentOrder: { assigneeId, deliveredByTeamId: teamA, opsStage: 'IN_PROGRESS' }, extraTeams: [{ teamId: teamB }] },
    });
    const run = async (assigneeId: string | null) => (await turnOwnersOf(prisma, [turn(assigneeId)] as never, new Date())).get(sharedId)!;
    expect(await run(devB.id)).toEqual({ ownerIds: [devB.id], leadIds: [leadB.id] });
    expect(await run(devA.id)).toEqual({ ownerIds: [devA.id], leadIds: [leadA.id] });
    expect(await run(null)).toEqual({ ownerIds: [leadA.id], leadIds: [leadA.id] });
  });
});

describe('thread followers (ADR 0096 / 0097 §12)', () => {
  it("the extra team's Lead sees and removes a follower; an outsider may not", async () => {
    const view = await request(app).get(`/api/v1/work/projects/${sharedId}`).set(auth(leadB.id));
    expect(view.status).toBe(200);
    expect(view.body.data.canRemoveFollowers).toBe(true);
    expect([403, 404]).toContain((await request(app).delete(`/api/v1/work/projects/${sharedId}/followers/${keeper.id}`).set(auth(outsider.id))).status);
    expect((await request(app).delete(`/api/v1/work/projects/${sharedId}/followers/${keeper.id}`).set(auth(leadB.id))).status).toBe(200);
    expect(await prisma.projectFollower.count({ where: { projectId: sharedId } })).toBe(0);
  });
});
