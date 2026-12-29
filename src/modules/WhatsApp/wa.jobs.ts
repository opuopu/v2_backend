import type { JobWithMetadata, PgBoss } from 'pg-boss';
import { registerJob } from '../../jobs/registry';
import { prisma } from '../../lib/prisma';
import { runDcReminder } from './wa.automation';
import { loadWaCredentials } from './wa.config';
import { processWaEvent } from './wa.inbound';
import { runDcSend } from './wa.outbound';
import { enqueueProcessEvent, enqueueSend, WA_QUEUE, type DcReminderJob, type DcSendJob, type ProcessEventJob } from './wa.queue';
import { syncTemplates } from './wa.templates';

// ADR 0140 §9-10: the WhatsApp worker queues and the daily jobs (times in Asia/Dhaka, the registry default).

const STUCK_MS = 10 * 60 * 1000;
const MAX_EVENT_ATTEMPTS = 10;

/** Daily: copies the templates. Does nothing while WhatsApp is not set up. */
export const runTemplatesSync = async (): Promise<void> => {
  const creds = await loadWaCredentials();
  if (!creds?.wabaId) return;
  await syncTemplates();
};

/** Daily: re-queues QUEUED messages older than 10 minutes and webhook events that were never processed. */
export const runDcReconcile = async (now: Date = new Date()): Promise<{ messages: number; events: number }> => {
  const before = new Date(now.getTime() - STUCK_MS);
  const [stuck, events] = await Promise.all([
    prisma.dcMessage.findMany({ where: { direction: 'OUT', sendStatus: 'QUEUED', waMessageId: null, createdAt: { lt: before } }, select: { id: true }, take: 1000 }),
    prisma.waWebhookEvent.findMany({ where: { processedAt: null, receivedAt: { lt: before }, attempts: { lt: MAX_EVENT_ATTEMPTS } }, select: { id: true }, take: 1000 }),
  ]);
  for (const m of stuck) await enqueueSend(m.id);
  for (const e of events) await enqueueProcessEvent(e.id);
  return { messages: stuck.length, events: events.length };
};

registerJob({ name: 'wa-templates-sync', cron: '15 3 * * *', singleton: true, handler: runTemplatesSync });
registerJob({ name: 'dc-reconcile', cron: '*/10 * * * *', singleton: true, handler: async () => void (await runDcReconcile()) });

/** Starts the data-carrying queues in the worker (worker.ts). */
export const startWhatsAppWorker = async (boss: PgBoss): Promise<void> => {
  await boss.createQueue(WA_QUEUE.PROCESS_EVENT);
  // One queued and one active job per message id: a message never goes out twice at once.
  await boss.createQueue(WA_QUEUE.DC_SEND, { policy: 'stately' });
  // One waiting reminder per client and rule.
  await boss.createQueue(WA_QUEUE.DC_REMINDER, { policy: 'short' });

  await boss.work<ProcessEventJob>(WA_QUEUE.PROCESS_EVENT, { batchSize: 1, localConcurrency: 2, pollingIntervalSeconds: 1 }, async ([job]) => {
    await processWaEvent(BigInt(job.data.eventId));
  });
  await boss.work<DcSendJob>(WA_QUEUE.DC_SEND, { batchSize: 1, localConcurrency: 2, pollingIntervalSeconds: 1, includeMetadata: true }, async ([job]) => {
    await runDcSend(BigInt(job.data.messageId), { final: job.retryCount >= (job as JobWithMetadata<DcSendJob>).retryLimit });
  });
  await boss.work<DcReminderJob>(WA_QUEUE.DC_REMINDER, { batchSize: 1, pollingIntervalSeconds: 5 }, async ([job]) => {
    await runDcReminder(job.data);
  });
};
