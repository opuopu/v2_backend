import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestData, removeTestData, TEST_ACCOUNTS } from '../../scripts/test-data/testData';
import { createTestPrisma } from '../helpers/db';

// ADR 0049 (T-227) against the database in .env: create the test data next to real rows tagged with a
// random suffix, add activity on both sides, remove, and check the real rows are exactly as they were.
// Skipped when test data already exists there, so a run never wipes data someone seeded on purpose.

const tag = randomUUID().slice(0, 8);
const prisma = createTestPrisma();
const now = new Date();

let skip = false;
const ids: Record<string, string> = {};
const projectIds: string[] = [];
let originals: { id: string; teamId: string | null; serviceLineId: string | null; deliveredBy: string | null; profileId: string | null }[] = [];

const project = (profileName: string, profileId: string | null, team: { teamId: string; serviceLineId: string; deliveredBy: string } | null) =>
  prisma.project.create({
    data: {
      orderNumber: `T221-${tag}-${projectIds.length}`,
      sourceId: ids.source,
      rowHash: 'h',
      profileName,
      profileId,
      clientUserId: `client-${projectIds.length}`,
      status: 'WIP',
      lastSyncedAt: now,
      ...(team ?? {}),
    },
    select: { id: true },
  });

beforeAll(async () => {
  skip = (await prisma.user.count({ where: { isTest: true } })) > 0;
  if (skip) return;
  const sales = await prisma.orgUnit.upsert({ where: { departmentKind: 'SALES' }, update: {}, create: { name: 'Sales', type: 'DEPARTMENT', departmentKind: 'SALES' } });
  const ops = await prisma.orgUnit.upsert({ where: { departmentKind: 'OPERATION' }, update: {}, create: { name: 'Operation', type: 'DEPARTMENT', departmentKind: 'OPERATION' } });
  ids.real = (await prisma.user.create({
    data: { employeeId: `T221-${tag}`, fullName: 'T221 Real', email: `t221-${tag}@example.test`, accountStatus: 'ACTIVE' },
  })).id;
  ids.source = (await prisma.sheetSource.create({ data: { month: new Date('1900-05-01'), spreadsheetId: 's', tabName: `T221 ${tag}`, createdById: ids.real } })).id;
  ids.line = (await prisma.orgUnit.create({ data: { name: `T221 SL ${tag}`, type: 'SERVICE_LINE', parentId: ops.id } })).id;
  ids.team = (await prisma.orgUnit.create({ data: { name: `T221 Team ${tag}`, type: 'TEAM', parentId: ids.line } })).id;
  ids.salesTeam = (await prisma.orgUnit.create({ data: { name: `T221 Sales ${tag}`, type: 'TEAM', parentId: sales.id } })).id;
  await prisma.membership.create({ data: { userId: ids.real, unitId: ids.salesTeam } });
  for (const n of ['free1', 'free2', 'free3']) ids[n] = (await prisma.profile.create({ data: { name: `t221_${n}_${tag}` } })).id;
  ids.taken = (await prisma.profile.create({ data: { name: `t221_taken_${tag}`, salesTeamId: ids.salesTeam } })).id;

  const realTeam = { teamId: ids.team, serviceLineId: ids.line, deliveredBy: 'Real Team | Lead' };
  for (const [name, pid, team] of [
    [`t221_free1_${tag}`, ids.free1, realTeam],
    [`t221_free1_${tag}`, ids.free1, null],
    [`t221_free2_${tag}`, ids.free2, null],
    [`t221_free3_${tag}`, ids.free3, realTeam],
    [`t221_taken_${tag}`, ids.taken, realTeam],
    [`T221_New_${tag}`, null, null],
    [`t221_new_${tag}`, null, realTeam],
  ] as const) {
    projectIds.push((await project(name, pid, team)).id);
  }
  originals = await prisma.project.findMany({
    where: { id: { in: projectIds } },
    select: { id: true, teamId: true, serviceLineId: true, deliveredBy: true, profileId: true },
  });
}, 60_000);

afterAll(async () => {
  if (!skip) {
    if ((await prisma.user.count({ where: { isTest: true } })) > 0) await removeTestData(prisma);
    await prisma.issueEntry.deleteMany({ where: { orderNumber: { startsWith: `T221-${tag}` } } });
    if (ids.conv) {
      await prisma.message.deleteMany({ where: { conversationId: ids.conv } });
      await prisma.conversation.deleteMany({ where: { id: ids.conv } });
    }
    await prisma.notification.deleteMany({ where: { recipientId: ids.real } });
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
    await prisma.profile.deleteMany({ where: { name: { endsWith: tag } } });
    await prisma.membership.deleteMany({ where: { userId: ids.real } });
    for (const u of [ids.team, ids.line, ids.salesTeam]) if (u) await prisma.orgUnit.deleteMany({ where: { id: u } });
    if (ids.source) await prisma.sheetSource.deleteMany({ where: { id: ids.source } });
    if (ids.real) await prisma.user.deleteMany({ where: { id: ids.real } });
  }
  await prisma.$disconnect();
}, 60_000);

describe('test data create and remove (database)', () => {
  it('creates, is idempotent, and removes only test rows', async (ctx) => {
    if (skip) ctx.skip();
    const opts = { password: 'shared-test-password', rounds: 4, sourceId: ids.source, minProfiles: 4, maxProfiles: 4 };
    const first = await createTestData(prisma, opts);

    // Accounts, units and memberships.
    const users = await prisma.user.findMany({ where: { isTest: true }, select: { id: true, employeeId: true, email: true, accountStatus: true, memberships: { select: { position: true, unit: { select: { name: true, isTest: true } } } } } });
    expect(users.map((u) => u.employeeId).sort()).toEqual(TEST_ACCOUNTS.map((a) => a.employeeId).sort());
    for (const u of users) {
      expect(u.employeeId).toMatch(/^\d{5}$/);
      expect(u.accountStatus).toBe('ACTIVE');
      expect(u.email.endsWith(`@${first.domain}`)).toBe(true);
      expect(u.memberships).toHaveLength(1);
      expect(u.memberships[0].unit.isTest).toBe(true);
    }
    const lead = users.find((u) => u.employeeId === '29001')!;
    expect(lead.memberships[0]).toMatchObject({ position: 'HEAD', unit: { name: 'Test Ops Team' } });

    // Three free profiles linked, one made for the unmatched name, the real team's profile left alone.
    const testTeam = await prisma.orgUnit.findFirstOrThrow({ where: { name: 'Test Sales Team', isTest: true } });
    const opsTeam = await prisma.orgUnit.findFirstOrThrow({ where: { name: 'Test Ops Team', isTest: true } });
    expect(first.profiles.map((p) => p.createdByTest).filter(Boolean)).toHaveLength(1);
    expect(first.profiles).toHaveLength(4);
    expect(first.taken.map((t) => t.name)).toContain(`t221_taken_${tag}`);
    expect((await prisma.profile.findUniqueOrThrow({ where: { id: ids.taken } })).salesTeamId).toBe(ids.salesTeam);
    for (const n of ['free1', 'free2', 'free3']) {
      expect((await prisma.profile.findUniqueOrThrow({ where: { id: ids[n] } })).salesTeamId).toBe(testTeam.id);
    }
    const moved = await prisma.project.findMany({ where: { id: { in: projectIds }, teamId: opsTeam.id } });
    expect(moved).toHaveLength(6); // every project but the taken profile's

    // Running it again changes nothing.
    const second = await createTestData(prisma, opts);
    expect(second.profiles).toEqual(first.profiles);
    expect(await prisma.testProjectLink.count({ where: { projectId: { in: projectIds } } })).toBe(6);

    // Activity on both sides.
    const movedWithTeam = projectIds[0];
    const testItem = await prisma.workItem.create({ data: { projectId: movedWithTeam, kind: 'WORK_UPDATE', fromSide: 'OPERATION', status: 'NEW', createdById: lead.id } });
    await prisma.workEvent.create({ data: { projectId: movedWithTeam, itemId: testItem.id, type: 'POSTED', actorId: lead.id } });
    const realItem = await prisma.workItem.create({ data: { projectId: movedWithTeam, kind: 'CLIENT_MESSAGE', fromSide: 'SALES', status: 'ACKNOWLEDGED', ownerId: lead.id, createdById: ids.real } });
    await prisma.notification.create({ data: { recipientId: lead.id, type: 'T221', payload: {} } });
    const realNote = await prisma.notification.create({ data: { recipientId: ids.real, type: 'T221', payload: {} } });
    await prisma.pushSubscription.create({ data: { userId: lead.id, endpoint: `https://push.test/${tag}`, p256dh: 'k', auth: 'a' } });
    const realIssue = await prisma.issueEntry.create({
      data: { orderNumber: `T221-${tag}-issue`, projectId: movedWithTeam, clientName: 'c', summary: 's', serviceLineId: moved[0].serviceLineId!, teamId: opsTeam.id, createdById: ids.real },
    });
    ids.conv = (await prisma.conversation.create({ data: { type: 'GROUP', name: `T221 ${tag}`, createdById: ids.real } })).id;
    await prisma.conversationMember.createMany({ data: [{ conversationId: ids.conv, userId: ids.real }, { conversationId: ids.conv, userId: lead.id }] });
    const realMsg = await prisma.message.create({ data: { conversationId: ids.conv, senderId: ids.real, body: 'real', clientId: randomUUID() } });
    const testMsg = await prisma.message.create({ data: { conversationId: ids.conv, senderId: lead.id, body: 'test', clientId: randomUUID() } });
    await prisma.conversation.update({ where: { id: ids.conv }, data: { lastMessageId: testMsg.id } });

    const removed = await removeTestData(prisma);
    expect(removed.usersDeleted).toBe(5);

    // Test rows gone.
    expect(await prisma.user.count({ where: { isTest: true } })).toBe(0);
    expect(await prisma.orgUnit.count({ where: { isTest: true } })).toBe(0);
    expect(await prisma.profile.count({ where: { isTest: true } })).toBe(0);
    expect(await prisma.testProfileLink.count()).toBe(0);
    expect(await prisma.testProjectLink.count()).toBe(0);
    expect(await prisma.workItem.findUnique({ where: { id: testItem.id } })).toBeNull();
    expect(await prisma.message.findUnique({ where: { id: testMsg.id } })).toBeNull();
    expect(await prisma.pushSubscription.count({ where: { endpoint: `https://push.test/${tag}` } })).toBe(0);

    // Real rows exactly as they were.
    const after = await prisma.project.findMany({
      where: { id: { in: projectIds } },
      select: { id: true, teamId: true, serviceLineId: true, deliveredBy: true, profileId: true },
    });
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(originals.sort((a, b) => a.id.localeCompare(b.id)));
    for (const n of ['free1', 'free2', 'free3']) {
      expect((await prisma.profile.findUniqueOrThrow({ where: { id: ids[n] } })).salesTeamId).toBeNull();
    }
    expect((await prisma.profile.findUniqueOrThrow({ where: { id: ids.taken } })).salesTeamId).toBe(ids.salesTeam);
    expect(await prisma.user.findUnique({ where: { id: ids.real } })).not.toBeNull();
    expect(await prisma.membership.count({ where: { userId: ids.real, unitId: ids.salesTeam } })).toBe(1);
    expect(await prisma.orgUnit.count({ where: { id: { in: [ids.team, ids.line, ids.salesTeam] } } })).toBe(3);
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: realItem.id } })).toMatchObject({ createdById: ids.real, ownerId: null });
    expect(await prisma.notification.findUnique({ where: { id: realNote.id } })).not.toBeNull();
    expect(await prisma.issueEntry.findUniqueOrThrow({ where: { id: realIssue.id } })).toMatchObject({ serviceLineId: ids.line, teamId: ids.team });
    expect(await prisma.message.findUnique({ where: { id: realMsg.id } })).not.toBeNull();
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: ids.conv } })).toMatchObject({ lastMessageId: realMsg.id });
    expect(await prisma.conversationMember.count({ where: { conversationId: ids.conv } })).toBe(1);

    // Remove again is a no-op.
    const again = await removeTestData(prisma);
    expect(again.usersDeleted).toBe(0);
    expect(again.projectsRestored).toBe(0);
  }, 120_000);
});
