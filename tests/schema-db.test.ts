import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSeed } from '../prisma/seedData';
import { createTestPrisma, rejection } from './helpers/db';

// Runs against the database in .env. Every row is tagged with a random suffix and removed in afterAll.
const tag = randomUUID().slice(0, 8);
const prisma = createTestPrisma();

const seedEnv = {
  SEED_ADMIN_EMPLOYEE_ID: `T003-${tag}`,
  SEED_ADMIN_NAME: 'T003 Seed Test',
  SEED_ADMIN_EMAIL: `T003-${tag}@Example.test`,
  SEED_ADMIN_PASSWORD: randomUUID(),
  BCRYPT_SALT_ROUND: '4',
};
const sourceMonths = [new Date('1900-01-01'), new Date('1900-02-01'), new Date('1900-03-01')];

let departmentsBefore: string[] = [];
let adminId: string;
let secondUserId: string;
let serviceLineId: string;
let teamId: string;
let sourceId: string;
let conversationId: string;
let messageId: bigint;

const projectData = (orderNumber: string, valueCents: bigint) => ({
  orderNumber,
  sourceId,
  rowHash: 'hash',
  salesPersonId: adminId,
  orderDate: new Date('2026-01-01'),
  profileName: 'profile',
  clientUserId: 'client',
  deliveredBy: 'team',
  teamId,
  serviceLineId,
  status: 'WIP' as const,
  valueCents,
  lastSyncedAt: new Date(),
});

const issueData = (valueCents: bigint) => ({
  orderNumber: `T003-${tag}`,
  clientName: 'client',
  summary: 'summary',
  serviceLineId,
  createdById: adminId,
  valueCents,
});

beforeAll(async () => {
  departmentsBefore = (
    await prisma.orgUnit.findMany({ where: { type: 'DEPARTMENT' }, select: { id: true } })
  ).map((d) => d.id);

  await runSeed(prisma, seedEnv);
  const admin = await prisma.user.findUniqueOrThrow({
    where: { employeeId: seedEnv.SEED_ADMIN_EMPLOYEE_ID },
  });
  adminId = admin.id;

  const second = await prisma.user.create({
    data: {
      employeeId: `T003-${tag}-2`,
      fullName: 'T003 Second',
      email: `t003-${tag}-2@example.test`,
    },
  });
  secondUserId = second.id;

  const operation = await prisma.orgUnit.findUniqueOrThrow({
    where: { departmentKind: 'OPERATION' },
  });
  const serviceLine = await prisma.orgUnit.create({
    data: { name: `T003 line ${tag}`, type: 'SERVICE_LINE', parentId: operation.id },
  });
  serviceLineId = serviceLine.id;
  const team = await prisma.orgUnit.create({
    data: { name: `T003 team ${tag}`, type: 'TEAM', parentId: serviceLineId },
  });
  teamId = team.id;

  const source = await prisma.sheetSource.create({
    data: {
      month: sourceMonths[0],
      spreadsheetId: `T003-${tag}`,
      tabName: 'tab',
      createdById: adminId,
    },
  });
  sourceId = source.id;

  const conversation = await prisma.conversation.create({
    data: { name: `T003 ${tag}`, createdById: adminId },
  });
  conversationId = conversation.id;
  const message = await prisma.message.create({
    data: { conversationId, senderId: adminId, body: 'x'.repeat(4000), clientId: `${tag}-ok` },
  });
  messageId = message.id;
});

afterAll(async () => {
  const userIds = [adminId, secondUserId].filter(Boolean);
  await prisma.message.deleteMany({ where: { senderId: { in: userIds } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: userIds } } });
  await prisma.issueEntry.deleteMany({ where: { createdById: { in: userIds } } });
  await prisma.project.deleteMany({ where: { salesPersonId: { in: userIds } } });
  await prisma.sheetSource.deleteMany({ where: { createdById: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.orgUnit.deleteMany({ where: { name: `T003 team ${tag}` } });
  await prisma.orgUnit.deleteMany({ where: { name: `T003 line ${tag}` } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.orgUnit.deleteMany({
    where: { type: 'DEPARTMENT', id: { notIn: departmentsBefore } },
  });
  await prisma.$disconnect();
});

describe('seed', () => {
  it('creates the three departments and one Super Admin with a hashed password', async () => {
    const departments = await prisma.orgUnit.findMany({ where: { type: 'DEPARTMENT' } });
    expect(departments.map((d) => d.departmentKind).sort()).toEqual(['BDT', 'OPERATION', 'SALES']);

    const admin = await prisma.user.findUniqueOrThrow({ where: { id: adminId } });
    expect(admin.systemRole).toBe('SUPER_ADMIN');
    expect(admin.accountStatus).toBe('ACTIVE');
    expect(admin.email).toBe(seedEnv.SEED_ADMIN_EMAIL.toLowerCase());
    expect(admin.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(admin.passwordHash).not.toContain(seedEnv.SEED_ADMIN_PASSWORD);
  });

  it('can run twice without creating duplicates', async () => {
    const counts = async () => ({
      departments: await prisma.orgUnit.count({ where: { type: 'DEPARTMENT' } }),
      users: await prisma.user.count(),
    });
    const before = await counts();
    const hashBefore = (await prisma.user.findUniqueOrThrow({ where: { id: adminId } }))
      .passwordHash;

    const result = await runSeed(prisma, seedEnv);

    expect(result.adminCreated).toBe(false);
    expect(await counts()).toEqual(before);
    expect(before.departments).toBe(3);
    const hashAfter = (await prisma.user.findUniqueOrThrow({ where: { id: adminId } }))
      .passwordHash;
    expect(hashAfter).toBe(hashBefore);
  });

  it('refuses to run without the admin variables', async () => {
    await expect(runSeed(prisma, { ...seedEnv, SEED_ADMIN_PASSWORD: '' })).rejects.toThrow(
      /SEED_ADMIN_PASSWORD/,
    );
    await expect(runSeed(prisma, { ...seedEnv, SEED_ADMIN_EMAIL: undefined })).rejects.toThrow(
      /SEED_ADMIN_EMAIL/,
    );
  });
});

describe('raw SQL constraints', () => {
  it('rejects a negative valueCents on projects', async () => {
    await prisma.project.create({ data: projectData(`T003-${tag}-ok`, 0n) });
    const error = await rejection(
      prisma.project.create({ data: projectData(`T003-${tag}-neg`, -1n) }),
    );
    expect(error).toContain('projects_value_nonneg');
  });

  it('rejects a negative valueCents on issue entries', async () => {
    await prisma.issueEntry.create({ data: issueData(0n) });
    const error = await rejection(prisma.issueEntry.create({ data: issueData(-1n) }));
    expect(error).toContain('issues_value_nonneg');
  });

  it('rejects two HEADs on one unit', async () => {
    await prisma.membership.create({
      data: { userId: adminId, unitId: teamId, position: 'HEAD' },
    });
    const error = await rejection(
      prisma.membership.create({
        data: { userId: secondUserId, unitId: teamId, position: 'HEAD' },
      }),
    );
    expect(error).toMatch(/memberships_one_head|unitId/);

    // A second person in another position is still allowed.
    await prisma.membership.create({
      data: { userId: secondUserId, unitId: teamId, position: 'DEPUTY' },
    });
  });

  it('rejects an upper-case email', async () => {
    const error = await rejection(
      prisma.user.create({
        data: {
          employeeId: `T003-${tag}-3`,
          fullName: 'T003 Upper',
          email: `T003-${tag}-3@Example.test`,
        },
      }),
    );
    expect(error).toContain('users_email_lower');
  });

  it('rejects two current sheet sources', async () => {
    const current = (month: Date) =>
      prisma.sheetSource.create({
        data: {
          month,
          spreadsheetId: `T003-${tag}`,
          tabName: 'tab',
          isCurrent: true,
          createdById: adminId,
        },
      });
    const error = await rejection(
      (async () => {
        await current(sourceMonths[1]);
        await current(sourceMonths[2]);
      })(),
    );
    expect(error).toMatch(/sheet_sources_one_current|isCurrent/);
  });

  it('rejects a message body over 4,000 characters', async () => {
    const error = await rejection(
      prisma.message.create({
        data: {
          conversationId,
          senderId: adminId,
          body: 'x'.repeat(4001),
          clientId: `${tag}-long`,
        },
      }),
    );
    expect(error).toContain('messages_body_len');
  });

  it('rejects an attachment over 25 MB', async () => {
    const attachment = (sizeBytes: number) =>
      prisma.messageAttachment.create({
        data: { messageId, fileKey: `t003/${tag}`, name: 'file', mimeType: 'text/plain', sizeBytes },
      });
    await attachment(25 * 1024 * 1024);
    const error = await rejection(attachment(25 * 1024 * 1024 + 1));
    expect(error).toContain('attachments_size');
  });
});
