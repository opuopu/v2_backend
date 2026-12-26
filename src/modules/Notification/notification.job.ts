import type { PgBoss } from 'pg-boss';
import { registerJob } from '../../jobs/registry';
import { broadcastFanout, NOTICE_PUSH_QUEUE, REALTIME_FANOUT_QUEUE, runNoticePush, type FanoutJob, type NoticePushJob } from './notification.fanout';
import { deleteOldNotifications } from './notification.service';

// ADR 0047, ADR 0129: daily at 04:45 (Asia/Dhaka), notifications older than 60 days go. Work history is not touched.
registerJob({
  name: 'notificationRetention',
  cron: '45 4 * * *',
  singleton: true,
  handler: async () => {
    await deleteOldNotifications();
  },
});

/** ADR 0051: queue settings for realtime fan-out. Jobs in one batch run side by side; a burst is fetched without waiting. */
export const FANOUT_WORK_OPTIONS = { batchSize: 10, localConcurrency: 4, pollingIntervalSeconds: 0.5, burstWhenBatchFull: true } as const;

/**
 * ADR 0051 (T-237): push jobs. 2 x 10 events at a time, each sending 10 pushes side by side (push.deliver), so
 * at most 200 pushes are open at once. A push job is never retried by pg-boss: deliverPushes already retries
 * 5xx/429 and never throws.
 */
export const NOTICE_PUSH_WORK_OPTIONS = { batchSize: 10, localConcurrency: 2, pollingIntervalSeconds: 0.5, burstWhenBatchFull: true } as const;
const NOTICE_PUSH_INSERT = { retryLimit: 0 } as const;

/**
 * ADR 0051: one broadcast per event. The batch's pushes are then queued in one insert on the push queue, so live
 * delivery never waits for push services. A failed job (Centrifugo down) is retried by pg-boss; the other jobs
 * of the batch are not affected.
 */
export const startRealtimeFanoutWorker = async (boss: PgBoss): Promise<void> => {
  await boss.createQueue(REALTIME_FANOUT_QUEUE);
  await boss.createQueue(NOTICE_PUSH_QUEUE);
  await boss.work<FanoutJob>(REALTIME_FANOUT_QUEUE, FANOUT_WORK_OPTIONS, async (jobs) => {
    const results = await Promise.allSettled(jobs.map((job) => broadcastFanout(job.data)));
    const pushes = results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
    if (pushes.length) {
      try {
        await boss.insert(NOTICE_PUSH_QUEUE, pushes.map((data) => ({ data, ...NOTICE_PUSH_INSERT })));
      } catch (err) {
        // The broadcasts are out; send the pushes here rather than lose them (slower, but rare).
        console.warn('Notice push not queued; sending inline', (err as Error).message);
        await Promise.all(pushes.map(runNoticePush));
      }
    }
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length === 0) return;
    // A rejected handler would fail (and retry) the whole batch, so only the failed jobs are failed here. The
    // handler then resolves and pg-boss completes the rest; completion only touches jobs still active.
    await Promise.all(
      jobs.map((job, i) => (results[i].status === 'rejected' ? boss.fail(REALTIME_FANOUT_QUEUE, job.id, { message: String((results[i] as PromiseRejectedResult).reason) }) : null)),
    );
    console.warn(`Realtime fan-out: ${failed.length} of ${jobs.length} job(s) failed`, String(failed[0].reason));
  });
  await boss.work<NoticePushJob>(NOTICE_PUSH_QUEUE, NOTICE_PUSH_WORK_OPTIONS, async (jobs) => {
    await Promise.all(jobs.map((job) => runNoticePush(job.data)));
  });
};
