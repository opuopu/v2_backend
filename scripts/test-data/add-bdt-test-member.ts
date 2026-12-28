// Adds one isTest BDT member (employee ID 39020) for training videos, with profile access.
// Create only: an existing row is never updated or deleted. Safe to run again.
// Run from backend/: npx ts-node --transpile-only scripts/test-data/add-bdt-test-member.ts
import bcrypt from 'bcryptjs';

async function main() {
  await import('dotenv/config');
  const password = process.env.TEST_ACCOUNT_PASSWORD ?? '';
  if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) throw new Error('TEST_ACCOUNT_PASSWORD missing or invalid');
  const { default: config } = await import('../../src/config');
  const { prisma } = await import('../../src/lib/prisma');
  try {
    if (await prisma.user.findUnique({ where: { employeeId: '39020' } })) return console.log('39020 exists; nothing added.');
    const bdt = await prisma.orgUnit.findFirstOrThrow({ where: { name: 'BDT' } });
    const ref = await prisma.membership.findFirstOrThrow({
      where: { unitId: bdt.id, position: 'MEMBER', user: { accountStatus: 'ACTIVE' } },
      select: { user: { select: { email: true, toolPermissions: { select: { permission: true } } } } },
    });
    const coord = await prisma.user.findUniqueOrThrow({ where: { employeeId: '0004' }, select: { email: true } });
    const domain = (ref.user.email ?? coord.email ?? '@example.test').split('@')[1];
    await prisma.user.create({
      data: {
        employeeId: '39020', fullName: 'Tanvir Islam', email: `bdt.member.test@${domain}`,
        passwordHash: await bcrypt.hash(password, config.bcrypt_salt_rounds), emailVerifiedAt: new Date(),
        systemRole: 'USER', accountStatus: 'ACTIVE', mustChangePassword: false, isTest: true, profileAccess: true,
        memberships: { create: { unitId: bdt.id, position: 'MEMBER' } },
        toolPermissions: { create: ref.user.toolPermissions.map((p) => ({ permission: p.permission })) },
      },
    });
    console.log('Added 39020 Tanvir Islam, BDT member, isTest, profile access on. Restart the API so the org tree picks it up.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
