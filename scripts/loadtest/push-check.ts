import 'dotenv/config';
import { prisma } from '../../src/lib/prisma';
(async () => {
  const r = await prisma.$queryRawUnsafe<any[]>(`SELECT count(*)::int n, max("lastUsedAt") last, count(*) FILTER (WHERE "lastUsedAt" > now() - interval '40 minutes')::int recent FROM push_subscriptions`);
  console.log(r);
  await prisma.$disconnect();
})();
