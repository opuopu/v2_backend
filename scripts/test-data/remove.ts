import { environmentProblem } from './testData';

// ADR 0049: npm run seed:test:remove   Deletes all test data and restores what it changed. Safe to run again.
// Refuses NODE_ENV=production unless --i-confirm-production.

async function main() {
  await import('dotenv/config');
  const problem = environmentProblem(process.env, process.argv.slice(2));
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
    return;
  }
  const { prisma } = await import('../../src/lib/prisma');
  const { removeTestData } = await import('./testData');
  try {
    const report = await removeTestData(prisma);
    console.table(report);
    console.log('Restart the API so its cached org tree drops the removed units.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
