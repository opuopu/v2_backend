import { loadEnvironmentProblem } from './guard';

// ADR 0051 (T-228): npm run seed:load -- [--teams 10] [--members 40] [--projects 20] [--sink https://127.0.0.1:8789]
// Creates the load data (removing old load data first). Local, non-production databases only.

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

async function main() {
  await import('dotenv/config');
  const problem = loadEnvironmentProblem(process.env);
  if (problem) throw new Error(problem);
  const password = process.env.TEST_ACCOUNT_PASSWORD ?? '';
  if (!password) throw new Error('TEST_ACCOUNT_PASSWORD is not set. Set it in backend/.env and run again. Nothing was changed.');
  const { default: config } = await import('../../src/config');
  const { prisma } = await import('../../src/lib/prisma');
  const { createLoadData } = await import('./loadData');
  try {
    const report = await createLoadData(prisma, {
      teams: Number(arg('teams', '10')),
      members: Number(arg('members', '40')),
      projectsPerPair: Number(arg('projects', '20')),
      sinkUrl: arg('sink', `https://127.0.0.1:${process.env.LOADTEST_SINK_PORT ?? 8789}`),
      password,
      rounds: config.bcrypt_salt_rounds,
    });
    console.table(report);
    console.log('Restart the API and the worker so their cached org tree picks up the load units.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
