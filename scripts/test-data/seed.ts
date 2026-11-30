import { environmentProblem } from './testData';

// ADR 0049: npm run seed:test   Creates or refreshes the client test data. Safe to run again.
// Needs TEST_ACCOUNT_PASSWORD (8 to 72 bytes). Refuses NODE_ENV=production unless --i-confirm-production.

async function main() {
  await import('dotenv/config');
  const problem = environmentProblem(process.env, process.argv.slice(2));
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
    return;
  }
  const password = process.env.TEST_ACCOUNT_PASSWORD ?? '';
  if (!password) {
    console.error('TEST_ACCOUNT_PASSWORD is not set. Set it in backend/.env and run again. Nothing was changed.');
    process.exitCode = 1;
    return;
  }
  const { default: config } = await import('../../src/config');
  const { prisma } = await import('../../src/lib/prisma');
  const { createTestData } = await import('./testData');
  try {
    const report = await createTestData(prisma, { password, rounds: config.bcrypt_salt_rounds });
    console.log(`Email domain: ${report.domain}`);
    console.log('\nTest accounts (password: the value of TEST_ACCOUNT_PASSWORD)');
    console.table(report.accounts);
    console.log('\nProfiles in Test Sales Team');
    console.table(report.profiles);
    console.log('\nProfiles with projects this month that belong to a real team (left alone)');
    console.table(report.taken);
    console.log(`\nProjects Test Ops Team sees: ${report.opsProjects.length}`);
    console.table(report.opsProjects.slice(0, 50));
    console.log('\nRestart the API so its cached org tree picks up the new units.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
