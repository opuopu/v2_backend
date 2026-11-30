import { loadEnvironmentProblem } from './guard';

// ADR 0051 (T-228): npm run seed:load:remove   Deletes all load data. Safe to run again.

async function main() {
  await import('dotenv/config');
  const problem = loadEnvironmentProblem(process.env);
  if (problem) throw new Error(problem);
  const { prisma } = await import('../../src/lib/prisma');
  const { removeLoadData } = await import('./loadData');
  try {
    console.table(await removeLoadData(prisma));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
