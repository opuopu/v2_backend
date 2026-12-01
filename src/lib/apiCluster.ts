import cluster from 'cluster';

// ADR 0054 (T-248): the API runs as several Node processes on one port, so it can use more than one vCPU.

export const DEFAULT_API_PROCESSES = 3;
const MAX_API_PROCESSES = 16;
/** Defaults that match src/lib/prisma.ts and the PGBOSS_POOL_MAX default in src/config. */
const DEFAULT_DB_POOL = 20;
const DEFAULT_BOSS_POOL = 5;
const REFORK_DELAY_MS = 1_000;
const SHUTDOWN_GRACE_MS = 15_000;
/** Sent by the primary to ask an API process to finish its open requests and exit. */
export const SHUTDOWN_MESSAGE = 'portal:shutdown';

type Env = Record<string, string | undefined>;

/** `API_PROCESSES`: 1 to 16; anything else falls back to the default. */
export const apiProcessCount = (env: Env = process.env): number => {
  const n = Number(env.API_PROCESSES);
  return Number.isInteger(n) && n >= 1 && n <= MAX_API_PROCESSES ? n : DEFAULT_API_PROCESSES;
};

/** One process's part of a pool that is a total for the whole API (at least 2 connections). */
export const poolShare = (total: number, processes: number): number => Math.max(2, Math.ceil(total / processes));

const positive = (v: string | undefined, fallback: number) => (Number(v) > 0 ? Number(v) : fallback);

/** The env each process gets: `DB_POOL_MAX` and `PGBOSS_POOL_MAX` are split, so the T-236 connection budget holds. */
export const processEnv = (env: Env, processes: number): Record<string, string> => ({
  DB_POOL_MAX: String(poolShare(positive(env.DB_POOL_MAX, DEFAULT_DB_POOL), processes)),
  PGBOSS_POOL_MAX: String(poolShare(positive(env.PGBOSS_POOL_MAX, DEFAULT_BOSS_POOL), processes)),
});

/**
 * The primary: forks `processes` API processes, forks a new one when one dies, and on SIGTERM or SIGINT asks
 * each to finish its open requests and exit (a message, since signals do not reach forked processes on
 * Windows; they run src/server.ts's own shutdown), then exits.
 */
export const runPrimary = (processes: number): void => {
  // Round robin also on Windows, where the default leaves the spread to the OS.
  cluster.schedulingPolicy = cluster.SCHED_RR;
  const env = processEnv(process.env, processes);
  let stopping = false;
  const fork = () => cluster.fork(env);

  console.log(`API: ${processes} processes (pool ${env.DB_POOL_MAX} + pg-boss ${env.PGBOSS_POOL_MAX} each)`);
  for (let i = 0; i < processes; i++) fork();

  cluster.on('exit', (worker, code, signal) => {
    if (stopping) {
      if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(0);
      return;
    }
    console.warn(`API process ${worker.process.pid} exited (${signal ?? code}); starting another`);
    setTimeout(() => {
      if (!stopping) fork();
    }, REFORK_DELAY_MS);
  });

  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    console.log(`🛑 ${signal} received, stopping API processes...`);
    const workers = Object.values(cluster.workers ?? {});
    if (workers.length === 0) process.exit(0);
    for (const w of workers) {
      if (w?.isConnected()) w.send(SHUTDOWN_MESSAGE);
    }
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
};
