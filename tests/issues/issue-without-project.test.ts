import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-413 / ADR 0128: an issue raised for a project that is not in the portal, routed by the line's managers to a team
// and by that team's Lead to members.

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
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const auth = (id: string) => ({
  Authorization: jwt.sign(
    { userId: id, sessionVersion: 0 },
    'test_access_secret',
  ),
});
const shotBy = (u: U) => ({
  key: `ISSUE_ATTACHMENT/${u.id}/${randomUUID()}-shot.png`,
  name: 'shot.png',
  contentType: 'image/png',
  size: 100,
});
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `IWP-${tag}-${name}`,
      fullName: `${name} ${tag}`,
      email: `iwp-${tag}-${name.toLowerCase()}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });
const get = (as: U, path: string) =>
  request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const openIds = async (as: U) =>
  (
    (await get(as, '/work/issues?filter=open&limit=20')).body.data.items as {
      id: string;
    }[]
  ).map((i) => i.id);
const rowOf = async (as: U, id: string) =>
  (
    (await get(as, '/work/issues?filter=all&limit=20')).body.data
      .items as Record<string, unknown>[]
  ).find((i) => i.id === id);

let sales: U,
  admin: U,
  mgrA: U,
  mgrB: U,
  leadA: U,
  memA1: U,
  memA2: U,
  outsider: U,
  extraMgr: U | undefined;
const units: string[] = [];
let lineA = '';
let teamA1 = '';
let teamB1 = '';
let issueId = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({
    where: { departmentKind: kind, type: 'DEPARTMENT' },
    select: { id: true },
  });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({
    data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind },
    select: { id: true },
  });
  units.push(created.id);
  return created.id;
};
const unit = async (
  name: string,
  type: 'SERVICE_LINE' | 'TEAM',
  parentId: string,
) => {
  const id = (
    await prisma.orgUnit.create({
      data: { name: `${name} ${tag}`, type, parentId },
      select: { id: true },
    })
  ).id;
  units.push(id);
  return id;
};

beforeAll(async () => {
  [sales, admin, mgrA, mgrB, leadA, memA1, memA2, outsider] = await Promise.all(
    [
      mk('Sales'),
      mk('Admin', { systemRole: 'SUPER_ADMIN' }),
      mk('MgrA'),
      mk('MgrB'),
      mk('LeadA'),
      mk('MemA1'),
      mk('MemA2'),
      mk('Outsider'),
    ],
  );
  const ops = await dept('OPERATION');
  const salesDept = await dept('SALES');
  lineA = await unit('Mobile App', 'SERVICE_LINE', ops);
  const lineB = await unit('Web', 'SERVICE_LINE', ops);
  teamA1 = await unit('Code Crafters', 'TEAM', lineA);
  teamB1 = await unit('Web Team', 'TEAM', lineB);
  const salesLine = await unit('Sales line', 'SERVICE_LINE', salesDept);
  const salesTeam = await unit('Sales team', 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: sales.id, unitId: salesTeam },
      { userId: mgrA.id, unitId: lineA, position: 'HEAD' },
      { userId: mgrB.id, unitId: lineB, position: 'HEAD' },
      { userId: leadA.id, unitId: teamA1, position: 'HEAD' },
      { userId: memA1.id, unitId: teamA1 },
      { userId: memA2.id, unitId: teamA1 },
      { userId: outsider.id, unitId: teamB1 },
    ],
  });
  invalidateOrgTree();
});

afterAll(async () => {
  const ids = [sales, admin, mgrA, mgrB, leadA, memA1, memA2, outsider, extraMgr]
    .filter((u): u is U => !!u)
    .map((u) => u.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  await prisma.issueEntry.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  for (const id of [...units].reverse())
    await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const raise = (as: U, over: Record<string, unknown> = {}) =>
  post(as, '/issues/without-project', {
    serviceLineId: lineA,
    clientName: 'mikara_shop',
    reason: 'CLIENT_UNHAPPY',
    remarks: 'Login crashes',
    attachments: [shotBy(as)],
    ...over,
  });

describe('raising an issue without a project', () => {
  it('raise options list the service lines with their managers, for Sales and the Super Admin only', async () => {
    const res = await get(sales, '/issues/raise-options');
    expect(res.status).toBe(200);
    const line = (
      res.body.data.serviceLines as { id: string; managers: { id: string }[] }[]
    ).find((l) => l.id === lineA);
    expect(line?.managers.map((m) => m.id)).toEqual([mgrA.id]);
    expect((await get(admin, '/issues/raise-options')).status).toBe(200);
    expect((await get(outsider, '/issues/raise-options')).status).toBe(403);
    expect((await get(mgrA, '/issues/raise-options')).status).toBe(403);
  });

  it('Sales raises it; it goes to the line managers', async () => {
    const res = await raise(sales);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      offPortal: true,
      clientName: 'mikara_shop',
      project: null,
      team: null,
      members: [],
      canAssignTeam: false,
    });
    expect(res.body.data.serviceLine.id).toBe(lineA);
    issueId = res.body.data.id;
    const sent = await prisma.notification.findMany({
      where: {
        type: 'ISSUE_RAISED',
        payload: { path: ['issueId'], equals: issueId },
      },
      select: { recipientId: true },
    });
    expect(sent.map((s) => s.recipientId)).toEqual([mgrA.id]);
  });

  it('the Super Admin may raise it; Operation people may not; a client name and a file are required', async () => {
    expect((await raise(admin)).status).toBe(201);
    expect((await raise(outsider)).status).toBe(403);
    expect((await raise(mgrA)).status).toBe(403);
    expect((await raise(sales, { clientName: '' })).status).toBe(400);
    expect((await raise(sales, { attachments: [] })).status).toBe(400);
    expect((await raise(sales, { serviceLineId: teamA1 })).status).toBe(400);
  });

  it('the line manager, the raiser and the Super Admin see it; other lines and the team do not yet', async () => {
    expect(await openIds(mgrA)).toContain(issueId);
    expect(await openIds(sales)).toContain(issueId);
    expect((await get(admin, `/issues/${issueId}`)).status).toBe(200);
    for (const u of [mgrB, leadA, memA1, outsider])
      expect(await openIds(u)).not.toContain(issueId);
    expect((await get(mgrB, `/issues/${issueId}`)).status).toBe(404);
  });
});

describe('routing it', () => {
  it('only the line manager or the Super Admin assigns a team, from that line, once', async () => {
    const row = await rowOf(mgrA, issueId);
    expect(row).toMatchObject({ canAssignTeam: true });
    expect(
      (row?.teamChoices as { id: string; leadName: string }[]).map((t) => [
        t.id,
        t.leadName,
      ]),
    ).toEqual([[teamA1, `LeadA ${tag}`]]);
    expect(
      (await post(sales, `/issues/${issueId}/team`, { teamId: teamA1 })).status,
    ).toBe(403);
    expect(
      (await post(mgrB, `/issues/${issueId}/team`, { teamId: teamA1 })).status,
    ).toBe(404);
    expect(
      (await post(leadA, `/issues/${issueId}/team`, { teamId: teamA1 })).status,
    ).toBe(404);
    expect(
      (await post(mgrA, `/issues/${issueId}/team`, { teamId: teamB1 })).status,
    ).toBe(400);
    const res = await post(mgrA, `/issues/${issueId}/team`, { teamId: teamA1 });
    expect(res.status).toBe(200);
    expect(res.body.data.team).toMatchObject({
      id: teamA1,
      leadName: `LeadA ${tag}`,
    });
    expect(
      (await post(admin, `/issues/${issueId}/team`, { teamId: teamA1 })).status,
    ).toBe(409);
    const told = await prisma.notification.findMany({
      where: {
        recipientId: leadA.id,
        payload: { path: ['issueId'], equals: issueId },
      },
    });
    expect(told).toHaveLength(1);
  });

  it('only the Lead of that team assigns members of the team', async () => {
    expect(await openIds(leadA)).toContain(issueId);
    const row = await rowOf(leadA, issueId);
    expect(row).toMatchObject({ canAssignMembers: true, canAssignTeam: false });
    expect(
      (row?.memberChoices as { id: string }[]).map((m) => m.id).sort(),
    ).toEqual([memA1.id, memA2.id].sort());
    expect(
      (await post(mgrA, `/issues/${issueId}/members`, { userIds: [memA1.id] }))
        .status,
    ).toBe(403);
    expect(
      (await post(admin, `/issues/${issueId}/members`, { userIds: [memA1.id] }))
        .status,
    ).toBe(403);
    expect(
      (await post(memA1, `/issues/${issueId}/members`, { userIds: [memA1.id] }))
        .status,
    ).toBe(404);
    expect(
      (
        await post(leadA, `/issues/${issueId}/members`, {
          userIds: [outsider.id],
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(leadA, `/issues/${issueId}/members`, { userIds: [] })).status,
    ).toBe(400);
    const res = await post(leadA, `/issues/${issueId}/members`, {
      userIds: [memA1.id],
    });
    expect(res.status).toBe(200);
    expect(
      (res.body.data.members as { id: string }[]).map((m) => m.id),
    ).toEqual([memA1.id]);
    expect(
      (res.body.data.assignLog as { type: string }[]).map((a) => a.type),
    ).toEqual(['ISSUE_CREATED', 'TEAM_ASSIGNED', 'MEMBERS_ASSIGNED']);
  });

  it('an assigned member sees it and may move it to any status; others in the team do not see it', async () => {
    expect(await openIds(memA2)).not.toContain(issueId);
    const row = await rowOf(memA1, issueId);
    expect(row?.statusChoices).toEqual(expect.arrayContaining(['WIP', 'RESOLVED', 'CANCELLED', 'DISPUTE']));
    const version = row?.version as number;
    expect(
      (
        await post(memA1, `/issues/${issueId}/status`, {
          status: 'WIP',
          note: 'Started work',
          version,
          attachments: [],
        })
      ).status,
    ).toBe(200);
  });

  it('the Lead resolves it with proof', async () => {
    const row = await rowOf(leadA, issueId);
    expect(row?.statusChoices).toContain('RESOLVED');
    const res = await post(leadA, `/issues/${issueId}/status`, {
      status: 'RESOLVED',
      note: 'Fixed the login',
      version: row?.version,
      attachments: [shotBy(leadA)],
    });
    expect(res.status).toBe(200);
    const told = await prisma.notification.findMany({
      where: {
        type: 'ISSUE_STATUS_CHANGED',
        AND: [
          { payload: { path: ['issueId'], equals: issueId } },
          { payload: { path: ['to'], equals: 'RESOLVED' } },
        ],
      },
      select: { recipientId: true },
    });
    expect(told.map((t) => t.recipientId).sort()).toEqual(
      [sales.id, mgrA.id, memA1.id].sort(),
    );
  });
});

describe('team choices across the lines a manager runs', () => {
  it('a manager of two lines may pick a team of the other line; a team outside their lines is rejected', async () => {
    const ops = await dept('OPERATION');
    const lineC = await unit('Design', 'SERVICE_LINE', ops);
    const teamC1 = await unit('Pixel Studio', 'TEAM', lineC);
    const noLineTeam = await unit('Growth Desk', 'TEAM', ops);
    const mgrAC = await mk('MgrAC');
    extraMgr = mgrAC;
    await prisma.membership.createMany({
      data: [
        { userId: mgrAC.id, unitId: lineA, position: 'HEAD' },
        { userId: mgrAC.id, unitId: lineC, position: 'HEAD' },
      ],
    });
    invalidateOrgTree();
    {
      const id = (await raise(sales)).body.data.id as string;
      const row = await rowOf(mgrAC, id);
      const choices = row?.teamChoices as {
        id: string;
        serviceLine: { id: string };
      }[];
      expect(choices.map((t) => [t.id, t.serviceLine.id])).toEqual([
        [teamA1, lineA],
        [teamC1, lineC],
      ]);
      const all = (
        (await rowOf(admin, id))?.teamChoices as { id: string }[]
      ).map((t) => t.id);
      expect(all[0]).toBe(teamA1);
      expect(all).toEqual(expect.arrayContaining([teamB1, teamC1, noLineTeam]));
      // A team with no service line above it comes after the line teams.
      expect(all.indexOf(noLineTeam)).toBeGreaterThan(all.indexOf(teamB1));
      expect(all.indexOf(noLineTeam)).toBeGreaterThan(all.indexOf(teamC1));
      expect(
        (await post(mgrAC, `/issues/${id}/team`, { teamId: teamB1 })).status,
      ).toBe(400);
      const res = await post(mgrAC, `/issues/${id}/team`, { teamId: teamC1 });
      expect(res.status).toBe(200);
      expect(res.body.data.team).toMatchObject({ id: teamC1 });
    }
  });
});
