import type { AlertHook } from './alert';
import { withFailureTracking } from './failureTracker';
import { DEFAULT_TIME_ZONE, type JobDefinition } from './registry';

/** The part of pg-boss the runner uses, so tests can pass a fake. */
export interface JobQueue {
  createQueue(name: string, options?: { policy?: 'standard' | 'singleton' }): Promise<void>;
  schedule(name: string, cron: string, data: object | null, options: { tz: string }): Promise<void>;
  work(name: string, handler: () => Promise<void>): Promise<string>;
}

export const startJobs = async (queue: JobQueue, jobs: JobDefinition[], hook: AlertHook): Promise<void> => {
  for (const job of jobs) {
    await queue.createQueue(job.name, { policy: job.singleton ? 'singleton' : 'standard' });
    await queue.schedule(job.name, job.cron, null, { tz: job.tz ?? DEFAULT_TIME_ZONE });
    await queue.work(job.name, withFailureTracking(job.name, job.handler, hook));
  }
};
