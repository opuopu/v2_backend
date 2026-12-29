import { PgBoss } from 'pg-boss';
import config from '../config';

// The API only sends jobs; the worker runs them. This sender keeps no schedule and runs no
// maintenance, and starts on first use. A singleton queue ignores a send while one is waiting.

let boss: Promise<PgBoss> | null = null;

const sender = (): Promise<PgBoss> => {
  boss ??= (async () => {
    const instance = new PgBoss({ connectionString: config.database_url, schedule: false, supervise: false, max: config.pgboss_pool_max });
    instance.on('error', (err) => console.error('Job queue error', err));
    await instance.start();
    return instance;
  })().catch((err) => {
    boss = null;
    throw err;
  });
  return boss;
};

/** Queues one run of a job now. Returns false when the queue refused it because one is already waiting. */
export const enqueueJob = async (name: string): Promise<boolean> => {
  const id = await (await sender()).send(name, {});
  return id !== null;
};

/** Queues one job that carries data and retries on its own (pg-boss retry options). */
export const enqueueWithData = async (
  name: string,
  data: object,
  options: { retryLimit: number; retryDelay: number; retryBackoff: boolean },
): Promise<void> => {
  await (await sender()).send(name, data, options);
};

/**
 * ADR 0140: queues one job with any pg-boss send options (singletonKey, startAfter, retries). Returns the job id, or
 * null when the queue policy refused it (one with the same singletonKey is already waiting).
 */
export const sendJob = async (name: string, data: object, options: Record<string, unknown> = {}): Promise<string | null> =>
  (await sender()).send(name, data, options);
