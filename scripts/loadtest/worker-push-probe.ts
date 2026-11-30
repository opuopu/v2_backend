// Starts the sink and puts one noticePush job on the queue, so the running worker sends it. Waits for it.
import 'dotenv/config';
import path from 'path';
import { prisma } from '../../src/lib/prisma';
import { enqueueWithData } from '../../src/lib/jobQueue';
import { startPushSink } from './pushSink';
(async () => {
  const sink = await startPushSink(Number(process.env.LOADTEST_SINK_PORT ?? 8789), path.join(process.cwd(), 'loadtest-results', '.certs'), 'ok');
  const u = await prisma.user.findFirst({ where: { employeeId: '720140' }, select: { id: true } });
  await enqueueWithData('noticePush', { userIds: [u!.id], notice: { title: 'probe', body: 'probe', tag: 'probe', url: '/my-work' } }, { retryLimit: 0, retryDelay: 0, retryBackoff: false });
  const until = Date.now() + 90_000;
  let got: unknown[] = [];
  while (Date.now() < until && got.length === 0) { await new Promise((r) => setTimeout(r, 1000)); got = sink.drain() as unknown[]; }
  console.log('arrived from worker', JSON.stringify(got));
  const j = await prisma.$queryRawUnsafe(`SELECT state, completed_on FROM pgboss.job WHERE name='noticePush' ORDER BY created_on DESC LIMIT 1`);
  console.log(j);
  await sink.close();
  await prisma.$disconnect();
  process.exit(0);
})();
