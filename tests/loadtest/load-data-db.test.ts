import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createLoadData,
  employeeIdOf,
  LOAD_EMAIL_DOMAIN,
  LOAD_PROFILE_PREFIX,
  LOAD_UNIT_PREFIX,
  loadDataExists,
  removeLoadData,
} from '../../scripts/loadtest/loadData';
import { createTestPrisma } from '../helpers/db';

// ADR 0051 (T-228) against the database in .env: a small load set is created and removed, and nothing of it
// is left. Skipped when load data already exists there, so a run never wipes a load set made on purpose.

const prisma = createTestPrisma();
const small = { teams: 2, members: 3, projectsPerPair: 2, password: 'load-test-pass-1', rounds: 4, sinkUrl: 'https://127.0.0.1:8789' };
let skip = false;
let clientTestUsers = 0;

beforeAll(async () => {
  skip = await loadDataExists(prisma);
  clientTestUsers = await prisma.user.count({ where: { isTest: true, NOT: { email: { endsWith: `@${LOAD_EMAIL_DOMAIN}` } } } });
});

afterAll(async () => {
  if (!skip && (await loadDataExists(prisma))) await removeLoadData(prisma);
  await prisma.$disconnect();
});

describe('seed:load and seed:load:remove', () => {
  it('creates paired teams, members, projects and push subscriptions, then removes every row', async (ctx) => {
    if (skip) ctx.skip();
    const report = await createLoadData(prisma, small);
    expect(report).toMatchObject({ salesTeams: 2, opsTeams: 2, users: 12, projects: 4, subscriptions: 12, removedFirst: false });

    const lead = await prisma.user.findUniqueOrThrow({
      where: { employeeId: employeeIdOf('OPERATION', 2, 1) },
      select: { isTest: true, memberships: { select: { position: true, unit: { select: { name: true, isTest: true } } } } },
    });
    expect(lead.isTest).toBe(true);
    expect(lead.memberships).toEqual([{ position: 'HEAD', unit: { name: `${LOAD_UNIT_PREFIX}Ops 02`, isTest: true } }]);

    // Running again replaces the set instead of doubling it.
    const again = await createLoadData(prisma, small);
    expect(again.removedFirst).toBe(true);
    expect(await prisma.user.count({ where: { email: { endsWith: `@${LOAD_EMAIL_DOMAIN}` } } })).toBe(12);

    await removeLoadData(prisma);
    expect(await loadDataExists(prisma)).toBe(false);
    expect(await prisma.profile.count({ where: { name: { startsWith: LOAD_PROFILE_PREFIX } } })).toBe(0);
    expect(await prisma.project.count({ where: { clientUserId: { startsWith: 'load-client-' } } })).toBe(0);
    expect(await prisma.pushSubscription.count({ where: { userAgent: 'loadtest' } })).toBe(0);
    // The client test data of ADR 0049 is untouched.
    expect(await prisma.user.count({ where: { isTest: true } })).toBe(clientTestUsers);
  }, 60_000);
});
