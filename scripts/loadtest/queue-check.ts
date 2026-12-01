import 'dotenv/config';
import { prisma } from '../../src/lib/prisma';
(async () => {
  console.log(await prisma.$queryRawUnsafe(`SELECT name, state, count(*)::int n FROM pgboss.job WHERE name IN ('realtimeFanout','noticePush') AND created_on > now() - interval '2 hours' GROUP BY 1,2 ORDER BY 1,2`));
  console.log(await prisma.$queryRawUnsafe(`SELECT name FROM pgboss.queue WHERE name IN ('realtimeFanout','noticePush')`));
  await prisma.$disconnect();
})();
