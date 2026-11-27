import { registerJob } from '../../jobs/registry';
import { QUEUE_CLEANUP_CRON } from './queue.constant';
import { cleanupQueues } from './queue.service';

export const queueCleanup = async (): Promise<void> => {
  await cleanupQueues();
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'queueCleanup', cron: QUEUE_CLEANUP_CRON, singleton: true, handler: queueCleanup });
