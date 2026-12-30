import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0142 follow-up: the Leader of an extra Operation team on a project sees, edits and resolves the project's issues
// as the main team's Leader does. A plain member of the extra team keeps what they had (nothing on these issues), and
// the Leader of a team not on the project still gets nothing.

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
const auth = (id: string) => ({
  Authorization: jwt.sign(
    { userId: id, sessionVersion: 0 },
    'test_access_secret',
  ),
});
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `IXT-${tag}-${name}`,
      fullName: `${name} ${tag}`,
      email: `ixt-${tag}-${name.toLowerCase()}@example.test`,
      accountStatus: 'ACTIVE',
    },
    select: { id: true },
  });

let sales: U, leadMain: U, leadExtra: U, memberExtra: U, leadOther: U;
const units: string[] = [];
let projectId = '';
let issueId = '';
let otherIssueId = '';

const dept = async () => {
  const found = await prisma.orgUnit.findFirst({
    where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' },
    select: { id: true },
  });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({
    data: {
      name: `OPERATION ${tag}`,
      type: 'DEPARTMENT',
      departmentKind: 'OPERATION',
    },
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

const version = async (id: string) =>
  (
    await prisma.issueEntry.findUniqueOrThrow({
      where: { id },
      select: { version: true },
    })
  ).version;
const open = (who: U, id = issueId) =>
  request(app).get(`/api/v1/issues/${id}`).set(auth(who.id));
const edit = async (who: U, id = issueId) =>
  request(app)
    .patch(`/api/v1/issues/${id}`)
    .set(auth(who.id))
    .send({
      pmAction: `Checked by ${who.id.slice(0, 4)}`,
      version: await version(id),
    });
const toWip = async (who: U, id = issueId) =>
  request(app)
    .post(`/api/v1/issues/${id}/status`)
    .set(auth(who.id))
    .send({
      status: 'WIP',
      note: 'Looking into it',
      version: await version(id),
      attachments: [],
    });
const listed = async (who: U) =>
  (
    (await request(app).get('/api/v1/issues').set(auth(who.id))).body.data as {
      id: string;
    }[]
  ).map((r) => r.id);

beforeAll(async () => {
  [sales, leadMain, leadExtra, memberExtra, leadOther] = await Promise.all([
    mk('Sales'),
    mk('LeadMain'),
    mk('LeadExtra'),
    mk('MemberExtra'),
    mk('LeadOther'),
  ]);
  const ops = await dept();
  const line = await unit('IXT line', 'SERVICE_LINE', ops);
  const tMain = await unit('IXT main', 'TEAM', line);
  const tExtra = await unit('IXT extra', 'TEAM', line);
  const tOther = await unit('IXT other', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: leadMain.id, unitId: tMain, position: 'HEAD' },
      { userId: leadExtra.id, unitId: tExtra, position: 'HEAD' },
      { userId: memberExtra.id, unitId: tExtra, position: 'MEMBER' },
      { userId: leadOther.id, unitId: tOther, position: 'HEAD' },
    ],
  });
  await prisma.userToolPermission.createMany({
    data: [leadMain, leadExtra, memberExtra, leadOther].flatMap((u) => [
      { userId: u.id, permission: 'ISSUE_CREATE' as const },
      { userId: u.id, permission: 'ISSUE_UPDATE' as const },
    ]),
  });
  projectId = (
    await prisma.project.create({
      data: {
        orderNumber: `IXT-${tag}`,
        rowHash: 'h',
        profileName: `ixt_${tag}`,
        clientUserId: `Client ${tag}`,
        name: `Client ${tag}`,
        teamId: tMain,
        serviceLineId: line,
        status: 'WIP',
        lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  await prisma.projectExtraTeam.create({ data: { projectId, teamId: tExtra } });
  const mkIssue = async (summary: string) =>
    (
      await prisma.issueEntry.create({
        data: {
          orderNumber: `IXT-${tag}`,
          projectId,
          clientName: `Client ${tag}`,
          summary,
          serviceLineId: line,
          teamId: tMain,
          createdById: sales.id,
        },
        select: { id: true },
      })
    ).id;
  issueId = await mkIssue(`Late files ${tag}`);
  otherIssueId = await mkIssue(`Wrong colours ${tag}`);
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = (
    await prisma.user.findMany({
      where: { employeeId: { startsWith: `IXT-${tag}-` } },
      select: { id: true },
    })
  ).map((u) => u.id);
  await prisma.issueEntry.deleteMany({
    where: { createdById: { in: userIds } },
  });
  await prisma.workEvent.deleteMany({ where: { projectId } });
  await prisma.projectExtraTeam.deleteMany({ where: { projectId } });
  const convs = (
    await prisma.conversation.findMany({
      where: { projectId },
      select: { id: true },
    })
  ).map((c) => c.id);
  await prisma.conversation.updateMany({
    where: { id: { in: convs } },
    data: { lastMessageId: null },
  });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({
    where: { conversationId: { in: convs } },
  });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.auditLog.deleteMany({
    where: { OR: [{ actorId: { in: userIds } }, { entityId: projectId }] },
  });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.notification.deleteMany({
    where: { recipientId: { in: userIds } },
  });
  await prisma.userToolPermission.deleteMany({
    where: { userId: { in: userIds } },
  });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse())
    await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('issues on a project with an extra Operation team', () => {
  it('the Leader of the extra team sees, edits and resolves the issue like the main Leader', async () => {
    for (const who of [leadMain, leadExtra]) {
      const res = await open(who);
      expect(res.status).toBe(200);
      expect(res.body.data.canEdit).toBe(true);
      expect(res.body.data.statusChoices).toEqual(
        expect.arrayContaining(['WIP', 'RESOLVED', 'CANCELLED']),
      );
    }
    expect(await listed(leadExtra)).toEqual(
      expect.arrayContaining([issueId, otherIssueId]),
    );

    const edited = await edit(leadExtra);
    expect(edited.status).toBe(200);
    expect(
      (
        await prisma.issueEntry.findUniqueOrThrow({
          where: { id: issueId },
          select: { pmAction: true },
        })
      ).pmAction,
    ).toContain('Checked by');

    const moved = await toWip(leadExtra);
    expect(moved.status).toBe(200);
    expect(
      await prisma.issueEntry.findUniqueOrThrow({
        where: { id: issueId },
        select: { status: true, statusChangedById: true },
      }),
    ).toEqual({ status: 'WIP', statusChangedById: leadExtra.id });
  });

  it('a plain member of the extra team keeps the rights they had: none on these issues', async () => {
    expect((await open(memberExtra, otherIssueId)).status).toBe(404);
    expect((await edit(memberExtra, otherIssueId)).status).toBe(404);
    expect((await toWip(memberExtra, otherIssueId)).status).toBe(404);
    expect(await listed(memberExtra)).not.toContain(otherIssueId);
  });

  it('the Leader of a team not on the project still gets nothing', async () => {
    expect((await open(leadOther, otherIssueId)).status).toBe(404);
    expect((await edit(leadOther, otherIssueId)).status).toBe(404);
    expect((await toWip(leadOther, otherIssueId)).status).toBe(404);
    expect(await listed(leadOther)).not.toContain(otherIssueId);
    expect(
      (
        await prisma.issueEntry.findUniqueOrThrow({
          where: { id: otherIssueId },
          select: { status: true },
        })
      ).status,
    ).toBe('OPEN');
  });
});
