import { PgBoss } from 'pg-boss';
import config from './config';
import { notifyAlertHook } from './jobs/notifyAlertHook';
import { getJobs } from './jobs/registry';
import { startJobs, type JobQueue } from './jobs/runner';

// Later tasks import their job modules here so they register before start.
import './modules/Sync/kam.job';
import './modules/Project/project.job';
import './modules/Auth/auth.job';
import './modules/Work/work.job';
import './modules/Notification/notification.job';
import { startChatPublishWorker } from './modules/Message/message.job';
import { startChatPushWorker } from './modules/Push/push.job';

async function main() {
  const boss = new PgBoss(config.database_url);
  boss.on('error', (err) => console.error('Job queue error', err));
  await boss.start();

  const queue: JobQueue = {
    createQueue: (name, options) => boss.createQueue(name, options),
    schedule: (name, cron, data, options) => boss.schedule(name, cron, data, options),
    work: (name, handler) => boss.work(name, async () => handler()),
  };
  await startJobs(queue, getJobs(), notifyAlertHook);
  // ADR 0052: no chat queues while chat is hidden.
  if (config.chat_enabled) {
    await startChatPublishWorker(boss);
    await startChatPushWorker(boss);
  }
  console.log(`Worker started with ${getJobs().length} job(s)`);

  const stop = async () => {
    await boss.stop();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error('Worker failed to start', err);
  process.exit(1);
});
