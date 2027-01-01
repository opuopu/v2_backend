import { PgBoss } from 'pg-boss';
import config from './config';
import { flushSentry, initSentry, reportError } from './lib/sentry';
import { notifyAlertHook } from './jobs/notifyAlertHook';
import { getJobs } from './jobs/registry';
import { startJobs, type JobQueue } from './jobs/runner';

// Later tasks import their job modules here so they register before start.
import './modules/Sync/kam.job';
import './modules/Project/project.job';
import './modules/Auth/auth.job';
import './modules/Work/work.job';
import './modules/Shift/shift.job';
import './modules/Ticket/ticket.job';
import './modules/Issue/issue.reminder';
import './modules/File/file.retention';
import './modules/Profile/profile.logRetention.job'; // ADR 0148
import './modules/MeetingRecording/meetingRecording.job';
import './modules/DirectClient/dc.job'; // ADR 0140
import { startRealtimeFanoutWorker } from './modules/Notification/notification.job';
import { startChatPublishWorker } from './modules/Message/message.job';
import { startChatPushWorker } from './modules/Push/push.job';
import { startAiWorker } from './modules/Ai/ai.job';
// ADR 0140: WhatsApp jobs (daily ones register on import) and its queues.
import { startWhatsAppWorker } from './modules/WhatsApp/wa.jobs';

async function main() {
  initSentry('worker');
  // ADR 0051 (T-236): an explicit pool, counted in the connection budget (runbook).
  const boss = new PgBoss({ connectionString: config.database_url, max: config.pgboss_pool_max });
  boss.on('error', (err) => {
    console.error('Job queue error', err);
    reportError(err, { job: 'pg-boss' });
  });
  await boss.start();

  const queue: JobQueue = {
    createQueue: (name, options) => boss.createQueue(name, options),
    schedule: (name, cron, data, options) => boss.schedule(name, cron, data, options),
    work: (name, handler) => boss.work(name, async () => handler()),
  };
  // ADR 0058: the 2-minute full KAM sync is gone; drop its stored schedule so nothing queues it again.
  // Jobs of earlier versions whose schedule may still be in the database (ADR 0107: one KAM run, kamAutoSync).
  for (const old of ['kamSync', 'kamStatusSync', 'kamAutoImport']) await boss.unschedule(old).catch(() => undefined);
  await startJobs(queue, getJobs(), notifyAlertHook);
  // ADR 0051: notification and My Work events, one broadcast each.
  await startRealtimeFanoutWorker(boss);
  // ADR 0063: AI runs happen only here, never inside an API request.
  await startAiWorker(boss);
  // ADR 0140: Direct Clients over WhatsApp (webhook events, sends, reminders).
  await startWhatsAppWorker(boss);
  // ADR 0052: no chat queues while chat is hidden.
  if (config.chat_enabled) {
    await startChatPublishWorker(boss);
    await startChatPushWorker(boss);
  }
  console.log(`Worker started with ${getJobs().length} job(s)`);

  const stop = async () => {
    await boss.stop();
    await flushSentry();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error('Worker failed to start', err);
  reportError(err, { job: 'start' });
  void flushSentry().finally(() => process.exit(1));
});
