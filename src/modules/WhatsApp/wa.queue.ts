import { sendJob } from '../../lib/jobQueue';

// ADR 0140 §8-10: the WhatsApp queues. The worker creates them (wa.jobs.ts); the API and the worker send to them.

export const WA_QUEUE = {
  PROCESS_EVENT: 'wa-process-event',
  DC_SEND: 'dc-send',
  DC_REMINDER: 'dc-reminder',
} as const;

export const DC_SEND_RETRY = { retryLimit: 5, retryDelay: 10, retryBackoff: true, retryDelayMax: 600 } as const;
export const PROCESS_EVENT_RETRY = { retryLimit: 5, retryDelay: 15, retryBackoff: true, retryDelayMax: 600 } as const;

export type ProcessEventJob = { eventId: string };
export type DcSendJob = { messageId: string };
export type DcReminderJob = { clientId: string; messageId: string; ruleId: string };

export const enqueueProcessEvent = (eventId: bigint) =>
  sendJob(WA_QUEUE.PROCESS_EVENT, { eventId: eventId.toString() } satisfies ProcessEventJob, { ...PROCESS_EVENT_RETRY, singletonKey: `event:${eventId}` });

/** singletonKey = message id: a message already waiting is not queued twice. */
export const enqueueSend = (messageId: bigint) =>
  sendJob(WA_QUEUE.DC_SEND, { messageId: messageId.toString() } satisfies DcSendJob, { ...DC_SEND_RETRY, singletonKey: messageId.toString() });

/** One reminder per client and rule while one waits (singletonKey `client:rule`). */
export const enqueueReminder = (job: DcReminderJob, startAfterSeconds: number) =>
  sendJob(WA_QUEUE.DC_REMINDER, job, { singletonKey: `${job.clientId}:${job.ruleId}`, startAfter: Math.max(1, Math.round(startAfterSeconds)), retryLimit: 2 });
