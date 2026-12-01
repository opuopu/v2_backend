import type { PgBoss } from 'pg-boss';
import { registerJob } from '../../jobs/registry';
import { CHAT_PUSH_QUEUE, cleanupPushSubscriptions, deliverChatPush, type ChatPushJob } from './push.deliver';

// Daily at 04:30 (Asia/Dhaka): browsers unused for 60 days, and those of people no longer active.
registerJob({
  name: 'pushSubscriptionCleanup',
  cron: '30 4 * * *',
  singleton: true,
  handler: async () => {
    await cleanupPushSubscriptions();
  },
});

/** Sends chat pushes (ADR 0029). A failed push is logged inside; a job error is logged and not retried. */
export const startChatPushWorker = async (boss: PgBoss): Promise<void> => {
  await boss.createQueue(CHAT_PUSH_QUEUE);
  // ADR 0051: each job catches its own errors, so a batch is safe; polled every 0.5 s.
  await boss.work<ChatPushJob>(CHAT_PUSH_QUEUE, { batchSize: 5, localConcurrency: 2, pollingIntervalSeconds: 0.5 }, async (jobs) => {
    for (const job of jobs) {
      try {
        await deliverChatPush(BigInt(job.data.messageId));
      } catch (err) {
        console.warn('Chat push job failed', (err as Error).message);
      }
    }
  });
};
