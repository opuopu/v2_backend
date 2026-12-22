import config from '../../config';
import { enqueueWithData } from '../../lib/jobQueue';
import { broadcast, broadcastStrict } from '../../lib/realtime';
import { pushNotice, type NoticePush } from '../Push/push.deliver';

// ADR 0051: a request saves its rows, commits and queues ONE job per event. The worker then sends ONE
// Centrifugo broadcast to every recipient's personal channel and queues popup events for Web Push
// (a separate queue, so pushes never hold up live delivery).
// No Centrifugo or push call is made inside a request; if the job cannot be queued, the event is
// broadcast once directly (logged) and the push is skipped.

export const REALTIME_FANOUT_QUEUE = 'realtimeFanout';

/**
 * The live event types on a personal channel (ADR 0051, ADR 0060 §5, v4 spec Part 7). Every event carries ids only;
 * the browser refetches what it shows. The ticket, assignment and stage names are reserved now and sent in Phase 3.
 */
export const REALTIME_EVENT = {
  NOTIFICATION: 'notification',
  WORK_CHANGED: 'work_changed',
  PROJECTS_CHANGED: 'projects_changed',
  ORDER_CREATED: 'order.created',
  HOLDER_CHANGED: 'holder.changed',
  SLA_ALERT: 'sla.alert',
  TICKET_OPENED: 'ticket.opened',
  TICKET_CLOSED: 'ticket.closed',
  ASSIGNMENT_CHANGED: 'assignment.changed',
  STAGE_CHANGED: 'stage.changed',
  // ADR 0063: an AI draft finished (or was refused); the browser reads it through GET /ai/results/:id.
  AI_RESULT: 'ai.result',
} as const;
export type RealtimeEventType = (typeof REALTIME_EVENT)[keyof typeof REALTIME_EVENT];
export const HOLDER_CHANGED = REALTIME_EVENT.HOLDER_CHANGED;

export type FanoutJob = {
  /** Every person whose personal channel gets the event. */
  userIds: string[];
  /** One shared payload for all of them. */
  event: Record<string, unknown>;
  /** Popup events only: who may get a browser push (muted people already left out) and what it says. */
  push?: { userIds: string[]; notice: NoticePush };
};

/** pg-boss retries a failed broadcast twice; the push runs only after the broadcast succeeded, so it is never sent twice. */
const RETRY = { retryLimit: 2, retryDelay: 1, retryBackoff: true } as const;

/** ADR 0110: how long a request waits for Centrifugo before it hands the event to the queue instead. */
export const DIRECT_PUBLISH_TIMEOUT_MS = 1500;

/**
 * Sends the fan-out of one event. Never throws.
 * ADR 0110 (REALTIME_PUBLISH=direct, the default): the request broadcasts once, right after its commit, and queues
 * only the push. If Centrifugo fails or does not answer in time, the whole event goes to the queue as ADR 0051 (the
 * worker retries it). A broadcast that arrived but answered late may then arrive twice; events carry ids only and
 * the browser refetches, so that is harmless.
 */
export const queueFanout = async (job: FanoutJob): Promise<void> => {
  const userIds = [...new Set(job.userIds)];
  const push = job.push && job.push.userIds.length ? { userIds: [...new Set(job.push.userIds)], notice: job.push.notice } : undefined;
  if (userIds.length === 0 && !push) return;
  if (config.realtime_publish === 'direct') {
    let sent = true;
    try {
      await broadcastStrict(userIds, job.event, DIRECT_PUBLISH_TIMEOUT_MS);
    } catch (err) {
      sent = false;
      console.warn('Direct publish failed; queueing the event', (err as Error).message);
    }
    if (sent) {
      if (!push) return;
      try {
        await enqueueWithData(NOTICE_PUSH_QUEUE, push satisfies NoticePushJob, { retryLimit: 0, retryDelay: 0, retryBackoff: false });
      } catch (err) {
        console.warn('Notice push not queued; skipped', (err as Error).message);
      }
      return;
    }
  }
  try {
    await enqueueWithData(REALTIME_FANOUT_QUEUE, { userIds, event: job.event, ...(push ? { push } : {}) } satisfies FanoutJob, RETRY);
  } catch (err) {
    console.warn('Fan-out job not queued; broadcasting directly, no push', (err as Error).message);
    await broadcast(userIds, job.event);
  }
};

/** ADR 0051 (T-237): pushes have their own queue, so a slow or hanging push service never delays the next broadcast. */
export const NOTICE_PUSH_QUEUE = 'noticePush';
export type NoticePushJob = { userIds: string[]; notice: NoticePush };

/**
 * The worker's fan-out step: one broadcast with all channels. Returns the push job to queue next (popup events),
 * or null. A broadcast failure throws so pg-boss retries; the push is queued only after the broadcast succeeded.
 */
export const broadcastFanout = async (job: FanoutJob): Promise<NoticePushJob | null> => {
  if (job.userIds.length) await broadcastStrict(job.userIds, job.event);
  return job.push?.userIds.length ? { userIds: job.push.userIds, notice: job.push.notice } : null;
};

/** The worker's push step for one event. Never throws (deliverPushes logs and counts failures). */
export const runNoticePush = (job: NoticePushJob): Promise<void> => pushNotice(job.userIds, job.notice);

/** Both steps in one go: the broadcast, then the pushes. Used where no queue sits between them (tests, tools). */
export const runFanout = async (job: FanoutJob): Promise<void> => {
  const push = await broadcastFanout(job);
  if (push) await runNoticePush(push);
};
