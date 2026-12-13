import { prisma } from '../src/lib/prisma';
import { runSeed } from './seedData';

runSeed(prisma, process.env)
  .then((result) => {
    console.log(
      result.adminCreated
        ? 'Seed done: departments ensured, Super Admin created.'
        : 'Seed done: departments ensured, Super Admin already exists.',
    );
    console.log(`Seed: ${result.slaSettingsAdded} sla.* setting(s) added.`);
  })
  .catch((e) => {
    console.error(e instanceof Error ? e.message : 'Seed failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
