import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadEnvironmentProblem } from './guard';
import { LOAD_EMAIL_DOMAIN, LOAD_UNIT_PREFIX } from './loadData';
import {
  counterRates,
  parsePrometheus,
  summariseDelivery,
  summarisePush,
  toMarkdown,
  type LiveEvent,
  type SentPost,
  type StepReport,
} from './metrics';
import { startPushSink, type PushSink, type SinkMode } from './pushSink';

// ADR 0051 (T-228): npm run loadtest -- [--label baseline] [--steps 50,100,200,300] [--seconds 60]
//   [--online 12] [--sink-mode ok|gone|error|hang] [--allow-real-recipients]
// Needs: the dev stack running (postgres, centrifugo, api, worker) and npm run seed:load done.
// For push numbers the API and worker must have VAPID keys and run with
//   NODE_EXTRA_CA_CERTS=<backend>/loadtest-results/.certs/sink-cert.pem

type Side = 'SALES' | 'OPERATION';
type LoadUser = { id: string; employeeId: string; team: number; side: Side; online: boolean; token?: string };

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const API = (process.env.LOADTEST_API_URL ?? 'http://localhost:5000/api/v1').replace(/\/$/, '');
const WS = process.env.LOADTEST_CENTRIFUGO_WS ?? 'ws://localhost:8000/connection/websocket';
const METRICS = process.env.LOADTEST_CENTRIFUGO_METRICS ?? 'http://localhost:8000/metrics';
const SINK_PORT = Number(process.env.LOADTEST_SINK_PORT ?? 8789);
const OUT_DIR = path.join(process.cwd(), 'loadtest-results');
const MAX_IN_FLIGHT = 2000;
const DRAIN_MS = 10_000;
const CENTRIFUGO_COUNTERS = ['centrifugo_api_command_duration_seconds_count', 'centrifugo_node_messages_sent_count'];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pool = async <T>(items: T[], size: number, fn: (t: T) => Promise<void>) => {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
};

const call = async (method: string, url: string, token?: string, body?: unknown) => {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; message?: string };
  return { status: res.status, json };
};

/** The item id of a live event, in the shape before (per-user notification) and after ADR 0051 (shared payload). */
const itemIdOf = (data: unknown): string | null => {
  const d = (data ?? {}) as { type?: string; itemId?: unknown; notification?: { payload?: { itemId?: unknown } } };
  if (d.type !== 'notification') return null;
  const v = d.notification?.payload?.itemId ?? d.itemId;
  return typeof v === 'string' ? v : null;
};

async function main() {
  await import('dotenv/config');
  const problem = loadEnvironmentProblem(process.env, { LOADTEST_API_URL: API, LOADTEST_CENTRIFUGO_WS: WS.replace(/^ws/, 'http'), LOADTEST_CENTRIFUGO_METRICS: METRICS });
  if (problem) throw new Error(problem);
  const password = process.env.TEST_ACCOUNT_PASSWORD ?? '';
  if (!password) throw new Error('TEST_ACCOUNT_PASSWORD is not set');

  const label = arg('label', 'run').replace(/[^a-z0-9-]/gi, '');
  const steps = arg('steps', '50,100,200,300').split(',').map(Number).filter((n) => n > 0);
  const seconds = Number(arg('seconds', '60'));
  const onlinePerTeam = Number(arg('online', '12'));
  const sinkMode = arg('sink-mode', 'ok') as SinkMode;

  const { prisma } = await import('../../src/lib/prisma');
  const { Centrifuge } = await import('centrifuge');
  const notes: string[] = [];
  const clients: { disconnect(): void }[] = [];
  let sink: PushSink | null = null;

  try {
    // ── Who is who ──
    const members = await prisma.membership.findMany({
      where: { user: { isTest: true, email: { endsWith: `@${LOAD_EMAIL_DOMAIN}` } }, unit: { isTest: true, name: { startsWith: LOAD_UNIT_PREFIX } } },
      select: { user: { select: { id: true, employeeId: true } }, unit: { select: { name: true } } },
    });
    if (members.length === 0) throw new Error('No load data. Run npm run seed:load first, then restart the API so it sees the new units.');
    const users: LoadUser[] = members.map((m) => {
      const side: Side = m.user.employeeId.startsWith('71') ? 'SALES' : 'OPERATION';
      const team = Number(m.user.employeeId.slice(2, 4));
      const member = Number(m.user.employeeId.slice(4, 6));
      return { id: m.user.id, employeeId: m.user.employeeId, team, side, online: member <= onlinePerTeam };
    });
    const teams = [...new Set(users.map((u) => u.team))].sort((a, b) => a - b);
    const byTeam = (side: Side, team: number) => users.filter((u) => u.side === side && u.team === team);

    // Real leaders above the load teams (department Managers) would get every load notice and push.
    const real = await prisma.membership.count({
      where: { position: 'MANAGER', user: { isTest: false, accountStatus: 'ACTIVE', deletedAt: null }, unit: { departmentKind: { in: ['SALES', 'OPERATION'] } } },
    });
    if (real > 0 && !flag('allow-real-recipients')) {
      throw new Error(`${real} real department Manager(s) would receive every load notice (and pushes to their real browsers). Re-run with --allow-real-recipients only if that is fine on this database.`);
    }
    if (real > 0) notes.push(`${real} real department Manager(s) also received load notices; they are not counted in live numbers.`);

    const projects = await prisma.project.findMany({
      where: { teamId: { not: null }, team: { isTest: true, name: { startsWith: LOAD_UNIT_PREFIX } } },
      select: {
        id: true,
        deliveredBy: true,
        currentOrder: { select: { assigneeId: true } },
        profile: { select: { holds: { where: { endedAt: null }, select: { userId: true } } } },
      },
    });
    // v2: the Sales writer of a project is its profile's holder, the Ops writer its order's assignee.
    type LoadProject = { id: string; writer: Record<Side, string | null> };
    const projectsOf = new Map<number, LoadProject[]>();
    for (const p of projects) {
      const t = Number((p.deliveredBy ?? '').slice(-2));
      const lp: LoadProject = { id: p.id, writer: { SALES: p.profile?.holds[0]?.userId ?? null, OPERATION: p.currentOrder?.assigneeId ?? null } };
      projectsOf.set(t, [...(projectsOf.get(t) ?? []), lp]);
    }
    const userById = new Map(users.map((u) => [u.id, u]));
    const writersOffline = users.filter((u) => !u.online && projects.some((p) => p.currentOrder?.assigneeId === u.id || p.profile?.holds.some((h) => h.userId === u.id)));
    if (writersOffline.length) notes.push(`${writersOffline.length} writers are not online; raise --online so every holder and assignee is connected.`);

    // ── Push sink ──
    try {
      sink = await startPushSink(SINK_PORT, path.join(OUT_DIR, '.certs'), sinkMode);
    } catch (err) {
      notes.push(`Push sink off: ${(err as Error).message}`);
    }

    // ── Log in and connect the online users ──
    const online = users.filter((u) => u.online);
    console.log(`Logging in ${online.length} online users...`);
    await pool(online, 10, async (u) => {
      const r = await call('POST', '/auth/login', undefined, { employeeId: u.employeeId, password });
      if (r.status !== 200 || typeof r.json.data?.accessToken !== 'string') throw new Error(`Login failed for ${u.employeeId}: ${r.status} ${r.json.message ?? ''}`);
      u.token = r.json.data.accessToken as string;
    });
    const live: LiveEvent[] = [];
    let connected = 0;
    for (const u of online) {
      const c = new Centrifuge(WS, {
        getToken: async () => {
          const r = await call('GET', '/chat/token', u.token);
          return r.json.data?.token as string;
        },
      });
      c.on('publication', (ctx: { data: unknown }) => {
        const itemId = itemIdOf(ctx.data);
        if (itemId) live.push({ userId: u.id, itemId, at: Date.now() });
      });
      c.on('connected', () => {
        connected += 1;
      });
      c.connect();
      clients.push(c);
    }
    const waitUntil = Date.now() + 30_000;
    while (connected < online.length && Date.now() < waitUntil) await sleep(200);
    if (connected < online.length) notes.push(`Only ${connected} of ${online.length} sockets connected.`);
    console.log(`${connected} sockets connected.`);

    // ── Samplers ──
    const scrape = async () => {
      try {
        return parsePrometheus(await (await fetch(METRICS)).text(), CENTRIFUGO_COUNTERS);
      } catch {
        return null;
      }
    };
    const queueNow = async () => {
      try {
        const rows = await prisma.$queryRaw<{ name: string; n: bigint }[]>`SELECT name, count(*)::bigint AS n FROM pgboss.job WHERE state IN ('created','retry','active') GROUP BY name`;
        return Object.fromEntries(rows.map((r) => [r.name, Number(r.n)])) as Record<string, number>;
      } catch {
        return null;
      }
    };
    const pgConnections = async () => {
      try {
        const rows = await prisma.$queryRaw<{ state: string | null; n: bigint }[]>`SELECT state, count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() GROUP BY state`;
        return Object.fromEntries(rows.map((r) => [r.state ?? 'other', Number(r.n)])) as Record<string, number>;
      } catch {
        return null;
      }
    };
    const pgCpu = (): string | null => {
      try {
        const out = execFileSync('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}'], { encoding: 'utf8', timeout: 15_000 });
        return out.split('\n').find((l) => l.includes('postgres'))?.split(' ')[1] ?? null;
      } catch {
        return null;
      }
    };
    let statements = true;
    try {
      await prisma.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
    } catch {
      statements = false;
      notes.push('pg_stat_statements is not available; slowest queries are not reported.');
    }
    const maxNotificationId = async () => (await prisma.notification.aggregate({ _max: { id: true } }))._max.id ?? BigInt(0);

    // ── Ramp ──
    const reports: StepReport[] = [];
    let postNo = 0;
    for (const rate of steps) {
      console.log(`Step ${rate}/s for ${seconds}s...`);
      const stepNotes: string[] = [];
      if (statements) await prisma.$executeRawUnsafe('SELECT pg_stat_statements_reset()').catch(() => undefined);
      const before = await scrape();
      const startId = await maxNotificationId();
      sink?.drain();
      const sent: SentPost[] = [];
      let inFlight = 0;
      let dropped = 0;
      const queueSamples: Record<string, number>[] = [];
      const sampler = setInterval(() => void queueNow().then((q) => q && queueSamples.push(q)), 1000);
      let cpu: string | null = null;
      const cpuTimer = setTimeout(() => {
        cpu = pgCpu();
      }, (seconds * 1000) / 2);

      const t0 = Date.now();
      const pending: Promise<void>[] = [];
      let issued = 0;
      while (Date.now() - t0 < seconds * 1000) {
        const due = Math.floor(((Date.now() - t0) / 1000) * rate);
        while (issued < due) {
          issued += 1;
          if (inFlight >= MAX_IN_FLIGHT) {
            dropped += 1;
            continue;
          }
          const n = postNo++;
          const team = teams[n % teams.length];
          const round = Math.floor(n / teams.length);
          const fromSide: Side = round % 2 === 0 ? 'SALES' : 'OPERATION';
          const toSide: Side = fromSide === 'SALES' ? 'OPERATION' : 'SALES';
          const list = projectsOf.get(team) ?? [];
          const project = list[Math.floor(round / 2) % list.length];
          const projectId = project.id;
          const sender = userById.get(project.writer[fromSide] ?? '') ?? byTeam(fromSide, team)[0];
          // v2: the other side's Lead (member 01) and the project's writer there hear about it live.
          const target = byTeam(toSide, team).filter((u) => u.employeeId.endsWith('01') || u.id === project.writer[toSide]);
          const post: SentPost = {
            itemId: null,
            sentAt: Date.now(),
            respondedAt: 0,
            status: 0,
            expectedLive: target.filter((u) => u.online).map((u) => u.id),
            expectedPush: target.filter((u) => !u.online).map((u) => u.id),
          };
          sent.push(post);
          inFlight += 1;
          const body = fromSide === 'SALES'
            ? { kind: 'CLIENT_MESSAGE', body: `Load test message ${n}`, attachments: [] }
            : { kind: 'WORK_UPDATE', body: `Load test update ${n}`, attachments: [], readyToShare: false };
          pending.push(
            call('POST', `/work/projects/${projectId}/items`, sender.token, body)
              .then((r) => {
                post.status = r.status;
                post.itemId = typeof r.json.data?.itemId === 'string' ? (r.json.data.itemId as string) : null;
              })
              .catch(() => {
                post.status = -1;
              })
              .finally(() => {
                post.respondedAt = Date.now();
                inFlight -= 1;
              }),
          );
        }
        await sleep(5);
      }
      const elapsed = (Date.now() - t0) / 1000;
      await Promise.all(pending);
      await sleep(DRAIN_MS);
      clearInterval(sampler);
      clearTimeout(cpuTimer);
      if (dropped) stepNotes.push(`${dropped} posts were not sent: ${MAX_IN_FLIGHT} requests were already waiting (the API could not keep up).`);

      const after = await scrape();
      const ids = new Set(sent.map((s) => s.itemId).filter(Boolean));
      const delivery = summariseDelivery(sent, live.filter((e) => ids.has(e.itemId)));
      const rows = Number((await prisma.notification.count({ where: { id: { gt: startId } } })));
      const queueTotals = queueSamples.map((q) => Object.values(q).reduce((s, v) => s + v, 0));
      const lastQueue = (await queueNow()) ?? {};
      const slowest = statements
        ? await prisma
            .$queryRawUnsafe<{ query: string; calls: bigint; mean: number }[]>(
              "SELECT query, calls, mean_exec_time AS mean FROM pg_stat_statements WHERE query NOT ILIKE '%pg_stat%' ORDER BY total_exec_time DESC LIMIT 5",
            )
            .then((r) => r.map((x) => ({ query: x.query, calls: Number(x.calls), meanMs: Number(x.mean) })))
            .catch(() => null)
        : null;
      const jobs = await prisma
        .$queryRaw<{ n: bigint; p50: number | null; p95: number | null }[]>`
          SELECT count(*)::bigint AS n,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM started_on - created_on) * 1000) AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM started_on - created_on) * 1000) AS p95
          FROM pgboss.job WHERE started_on >= ${new Date(t0)}`
        .then(async (r) => {
          const share = statements
            ? await prisma
                .$queryRawUnsafe<{ share: number | null }[]>(
                  "SELECT 100 * sum(total_exec_time) FILTER (WHERE query ILIKE '%pgboss%') / NULLIF(sum(total_exec_time), 0) AS share FROM pg_stat_statements WHERE query NOT ILIKE '%pg_stat%'",
                )
                .then((x) => (x[0]?.share === null || x[0]?.share === undefined ? null : Number(x[0].share)))
                .catch(() => null)
            : null;
          return { perSec: Number(r[0]?.n ?? 0) / (elapsed + DRAIN_MS / 1000), waitP50Ms: r[0]?.p50 ?? null, waitP95Ms: r[0]?.p95 ?? null, pgBossSharePercent: share };
        })
        .catch(() => null);
      const report: StepReport = {
        targetRate: rate,
        achievedRate: (sent.length - dropped) / elapsed,
        seconds: elapsed,
        delivery,
        push: sink ? summarisePush(sent, sink.drain()) : null,
        centrifugoCallsPerSec: before && after ? counterRates(before, after, elapsed + DRAIN_MS / 1000, 'method') : null,
        notificationRowsPerSec: rows / elapsed,
        queue: queueSamples.length ? { max: Math.max(...queueTotals), end: Object.values(lastQueue).reduce((s, v) => s + v, 0), byName: lastQueue } : null,
        jobs,
        postgres: { cpuPercent: cpu, connections: await pgConnections(), slowest },
        notes: stepNotes,
      };
      reports.push(report);
      console.log(
        `  ok ${delivery.ok}/${delivery.posts}, API p95 ${delivery.apiP95} ms, live p95 ${delivery.liveP95} ms, lost ${delivery.lostLive}, dup ${delivery.duplicateLive}`,
      );
      const failed = delivery.posts - delivery.ok + dropped;
      if (failed > delivery.posts / 2 || (delivery.apiP95 ?? 0) > 10_000) {
        notes.push(`Stopped after ${rate}/s: ${failed} of ${delivery.posts} posts failed or API p95 passed 10 s.`);
        break;
      }
    }

    const unknown = live.filter((e) => !reports.length || !e.itemId).length;
    if (unknown) notes.push(`${unknown} live events had no item id.`);

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const machine = `${os.cpus().length} CPU (${os.cpus()[0]?.model ?? 'unknown'}), ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.platform()}`;
    const title = `Real-time load test: ${label} (${new Date().toISOString()}, sink ${sinkMode}, ${onlinePerTeam} online per team)`;
    const md = toMarkdown(title, machine, reports) + (notes.length ? `\n## Notes\n\n${notes.map((n) => `- ${n}`).join('\n')}\n` : '');
    fs.writeFileSync(path.join(OUT_DIR, `${label}-${stamp}.json`), JSON.stringify({ title, machine, notes, steps: reports }, null, 2));
    fs.writeFileSync(path.join(OUT_DIR, `${label}-${stamp}.md`), md);
    console.log(md);
  } finally {
    for (const c of clients) c.disconnect();
    await sink?.close();
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
