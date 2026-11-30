// Notice pushes to many load users at once through the worker's code path, against a local sink.
import 'dotenv/config';
import path from 'path';
import { prisma } from '../../src/lib/prisma';
import { pushNotice } from '../../src/modules/Push/push.deliver';
import { startPushSink } from './pushSink';
(async () => {
  const sink = await startPushSink(Number(process.env.LOADTEST_SINK_PORT ?? 8789), path.join(process.cwd(), 'loadtest-results', '.certs'), 'ok');
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: '72' } }, select: { id: true }, take: 28 * 20 });
  const groups = Array.from({ length: 20 }, (_, g) => users.slice(g * 28, g * 28 + 28).map((u) => u.id));
  const t = Date.now();
  await Promise.all(groups.map((ids) => pushNotice(ids, { title: 'probe', body: 'probe', tag: 'probe', url: '/my-work' })));
  await new Promise((r) => setTimeout(r, 500));
  const got = sink.drain() as { status: number }[];
  console.log('users', users.length, 'arrived', got.length, 'ms', Date.now() - t);
  await sink.close();
  await prisma.$disconnect();
})();
