// ADR 0051 (T-228): pure summaries for the load test. No I/O here, so they can be unit tested.

export type SentPost = {
  /** Null when the post failed. */
  itemId: string | null;
  sentAt: number;
  respondedAt: number;
  status: number;
  /** Online users who should see a live notification for this post. */
  expectedLive: string[];
  /** Users with a push subscription and no open socket, who may get a push. */
  expectedPush: string[];
};

export type LiveEvent = { userId: string; itemId: string; at: number };
export type PushArrival = { userId: string; at: number; status: number };

/** Nearest-rank percentile; null for an empty list. */
export const percentile = (values: readonly number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
};

export type DeliverySummary = {
  posts: number;
  ok: number;
  errors: Record<string, number>;
  apiP50: number | null;
  apiP95: number | null;
  apiP99: number | null;
  expectedLive: number;
  deliveredLive: number;
  lostLive: number;
  duplicateLive: number;
  /** Events for an item this run never sent, or to someone who should not get it. */
  unexpectedLive: number;
  liveP50: number | null;
  liveP95: number | null;
};

/** Compares what was sent with what arrived on the sockets: latency, lost, duplicate and unexpected events. */
export const summariseDelivery = (sent: readonly SentPost[], live: readonly LiveEvent[]): DeliverySummary => {
  const errors: Record<string, number> = {};
  const byItem = new Map<string, SentPost>();
  for (const s of sent) {
    if (s.itemId && s.status >= 200 && s.status < 300) byItem.set(s.itemId, s);
    else errors[String(s.status)] = (errors[String(s.status)] ?? 0) + 1;
  }
  const ok = byItem.size;
  const seen = new Map<string, number>();
  const latencies: number[] = [];
  let unexpected = 0;
  let duplicates = 0;
  for (const e of live) {
    const post = byItem.get(e.itemId);
    if (!post || !post.expectedLive.includes(e.userId)) {
      unexpected += 1;
      continue;
    }
    const key = `${e.userId}|${e.itemId}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) duplicates += 1;
    else latencies.push(e.at - post.sentAt);
  }
  let expectedLive = 0;
  for (const p of byItem.values()) expectedLive += p.expectedLive.length;
  const deliveredLive = seen.size;
  const api = sent.filter((s) => s.status >= 200 && s.status < 300).map((s) => s.respondedAt - s.sentAt);
  return {
    posts: sent.length,
    ok,
    errors,
    apiP50: percentile(api, 50),
    apiP95: percentile(api, 95),
    apiP99: percentile(api, 99),
    expectedLive,
    deliveredLive,
    lostLive: expectedLive - deliveredLive,
    duplicateLive: duplicates,
    unexpectedLive: unexpected,
    liveP50: percentile(latencies, 50),
    liveP95: percentile(latencies, 95),
  };
};

export type PushSummary = { expected: number; arrived: number; lagP50: number | null; lagP95: number | null; byStatus: Record<string, number> };

/**
 * Push payloads are encrypted, so an arrival cannot name its post. Each user's arrivals are matched, in order,
 * to the posts that user should have been pushed for. The lag is therefore approximate under heavy reordering.
 */
export const summarisePush = (sent: readonly SentPost[], arrivals: readonly PushArrival[]): PushSummary => {
  const queue = new Map<string, number[]>();
  let expected = 0;
  for (const s of [...sent].sort((a, b) => a.sentAt - b.sentAt)) {
    if (!s.itemId || s.status < 200 || s.status >= 300) continue;
    for (const u of s.expectedPush) {
      const q = queue.get(u) ?? [];
      q.push(s.sentAt);
      queue.set(u, q);
      expected += 1;
    }
  }
  const byStatus: Record<string, number> = {};
  const lags: number[] = [];
  for (const a of [...arrivals].sort((x, y) => x.at - y.at)) {
    byStatus[String(a.status)] = (byStatus[String(a.status)] ?? 0) + 1;
    const sentAt = queue.get(a.userId)?.shift();
    if (sentAt !== undefined) lags.push(a.at - sentAt);
  }
  return { expected, arrived: arrivals.length, lagP50: percentile(lags, 50), lagP95: percentile(lags, 95), byStatus };
};

/** Prometheus text → counter totals per metric name and label set, for the names asked for. */
export const parsePrometheus = (text: string, names: readonly string[]): Map<string, number> => {
  const out = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9.eE+-]+|NaN|\+Inf|-Inf)/.exec(line);
    if (!m || !names.includes(m[1])) continue;
    const v = Number(m[3]);
    if (Number.isFinite(v)) out.set(`${m[1]}${m[2] ?? ''}`, (out.get(`${m[1]}${m[2] ?? ''}`) ?? 0) + v);
  }
  return out;
};

/** Per-second rate of each counter between two scrapes, grouped by the value of one label. */
export const counterRates = (before: Map<string, number>, after: Map<string, number>, seconds: number, label: string): Record<string, number> => {
  const rates: Record<string, number> = {};
  const re = new RegExp(`${label}="([^"]*)"`);
  for (const [key, v] of after) {
    const group = re.exec(key)?.[1] ?? key.split('{')[0];
    const delta = v - (before.get(key) ?? 0);
    if (delta <= 0) continue;
    rates[group] = (rates[group] ?? 0) + delta / Math.max(seconds, 0.001);
  }
  for (const k of Object.keys(rates)) rates[k] = Math.round(rates[k] * 10) / 10;
  return rates;
};

const fmt = (v: number | null | undefined, unit = '') => (v === null || v === undefined ? 'n/a' : `${Math.round(v)}${unit}`);

export type StepReport = {
  targetRate: number;
  achievedRate: number;
  seconds: number;
  delivery: DeliverySummary;
  push: PushSummary | null;
  centrifugoCallsPerSec: Record<string, number> | null;
  notificationRowsPerSec: number | null;
  queue: { max: number; end: number; byName: Record<string, number> } | null;
  /** pg-boss throughput and wait (started - created) for jobs started in the step, and pg-boss's share of Postgres time. */
  jobs: { perSec: number; waitP50Ms: number | null; waitP95Ms: number | null; pgBossSharePercent: number | null } | null;
  postgres: { cpuPercent: string | null; connections: Record<string, number> | null; slowest: { query: string; calls: number; meanMs: number }[] | null };
  notes: string[];
};

/** One Markdown table for a run, plus the slowest queries per step. */
export const toMarkdown = (title: string, machine: string, steps: readonly StepReport[]): string => {
  const lines = [
    `# ${title}`,
    '',
    `Machine: ${machine}. Numbers describe this machine and this stack, not the production VPS.`,
    '',
    '| Target/s | Achieved/s | Posts ok | Errors | API p95 | Live p95 | Lost | Dup | Unexpected | Centrifugo calls/s | Notif rows/s | Queue max/end | Jobs/s | Job wait p50/p95 | pg-boss % of PG | Push p95 lag (arrived/expected) | PG CPU | PG conns |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of steps) {
    const d = s.delivery;
    const calls = s.centrifugoCallsPerSec ? Object.entries(s.centrifugoCallsPerSec).map(([k, v]) => `${k} ${v}`).join(', ') || '0' : 'n/a';
    const errs = Object.entries(d.errors).map(([k, v]) => `${k}×${v}`).join(' ') || '0';
    const conns = s.postgres.connections ? Object.entries(s.postgres.connections).map(([k, v]) => `${k} ${v}`).join(', ') : 'n/a';
    const push = s.push ? `${fmt(s.push.lagP95, ' ms')} (${s.push.arrived}/${s.push.expected})` : 'off';
    const q = s.queue ? `${s.queue.max}/${s.queue.end}` : 'n/a';
    const j = s.jobs;
    const jobs = j ? `${j.perSec.toFixed(1)} | ${fmt(j.waitP50Ms, ' ms')} / ${fmt(j.waitP95Ms, ' ms')} | ${fmt(j.pgBossSharePercent, '%')}` : 'n/a | n/a | n/a';
    lines.push(
      `| ${s.targetRate} | ${s.achievedRate.toFixed(1)} | ${d.ok}/${d.posts} | ${errs} | ${fmt(d.apiP95, ' ms')} | ${fmt(d.liveP95, ' ms')} | ${d.lostLive}/${d.expectedLive} | ${d.duplicateLive} | ${d.unexpectedLive} | ${calls} | ${fmt(s.notificationRowsPerSec)} | ${q} | ${jobs} | ${push} | ${s.postgres.cpuPercent ?? 'n/a'} | ${conns} |`,
    );
  }
  for (const s of steps) {
    if (s.postgres.slowest?.length || s.notes.length) {
      lines.push('', `## ${s.targetRate}/s`);
      for (const n of s.notes) lines.push(`- ${n}`);
      for (const q of s.postgres.slowest ?? []) lines.push(`- ${q.meanMs.toFixed(1)} ms × ${q.calls}: \`${q.query.replace(/\s+/g, ' ').slice(0, 160)}\``);
    }
  }
  return lines.join('\n') + '\n';
};
