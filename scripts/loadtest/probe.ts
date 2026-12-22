import 'dotenv/config';
import { prisma } from '../../src/lib/prisma';
const API = process.env.LOADTEST_API_URL ?? 'http://localhost:5000/api/v1';
const call = async (m: string, u: string, t?: string, b?: unknown) => {
  const s = performance.now();
  const r = await fetch(API + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: t } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) });
  const j: any = await r.json().catch(() => ({}));
  return { status: r.status, j, ms: performance.now() - s };
};
(async () => {
  const q = await prisma.$queryRawUnsafe<any[]>(`SELECT name, count(*)::int n FROM pgboss.job WHERE state IN ('created','retry','active') GROUP BY name`);
  console.log('queue', q);
  const p = await prisma.project.findFirst({ where: { deliveredBy: { endsWith: '01' }, team: { isTest: true } }, select: { id: true } });
  const l = await call('POST', '/auth/login', undefined, { employeeId: '710101', password: process.env.TEST_ACCOUNT_PASSWORD });
  console.log('login', l.status, Math.round(l.ms));
  const tok = l.j.data.accessToken;
  const times: number[] = [];
  for (let i = 0; i < Number(process.argv[2] ?? 20); i++) {
    const r = await call('POST', `/work/projects/${p!.id}/items`, tok, { kind: 'CLIENT_MESSAGE', body: `probe ${i}`, attachments: [] });
    if (r.status !== 200) console.log(r.status, r.j.message);
    times.push(r.ms);
  }
  times.sort((a, b) => a - b);
  console.log('post ms p50', Math.round(times[times.length >> 1]), 'max', Math.round(times[times.length - 1]), 'all', times.map(Math.round).join(' '));
  const g = await call('GET', `/work/projects/${p!.id}`, tok);
  console.log('getProject', g.status, Math.round(g.ms), 'bytes', JSON.stringify(g.j).length);
  await prisma.$disconnect();
})();
