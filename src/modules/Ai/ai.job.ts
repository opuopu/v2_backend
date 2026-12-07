import type { PgBoss } from 'pg-boss';
import { AI_RUN_QUEUE, runAiJob, type AiRunJob } from './ai.service';

// ADR 0063 §4: AI runs only here, in the worker. Two at a time per worker; a failed run is never retried
// (it would spend twice), the person presses the button again.
export const AI_WORK_OPTIONS = { batchSize: 2, localConcurrency: 1, pollingIntervalSeconds: 1 } as const;

export const startAiWorker = async (boss: PgBoss): Promise<void> => {
  await boss.createQueue(AI_RUN_QUEUE);
  await boss.work<AiRunJob>(AI_RUN_QUEUE, AI_WORK_OPTIONS, async (jobs) => {
    await Promise.all(
      jobs.map((job) =>
        runAiJob(job.data.resultId).catch((err) => {
          console.error('AI run failed', (err as Error).name);
        }),
      ),
    );
  });
};
