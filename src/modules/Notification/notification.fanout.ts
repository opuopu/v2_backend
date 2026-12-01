import { enqueueWithData } from '../../lib/jobQueue';
import { broadcast, broadcastStrict } from '../../lib/realtime';
import { pushNotice, type NoticePush } from '../Push/push.deliver';

// ADR 0051: a request saves its rows, commits and queues ONE job per event. The worker then sends ONE
// Centrifugo broadcast to every recipient's personal channel and queues popup events for Web Push
// (a separate queue, so pushes never hold up live delivery).
// No Centrifugo or push call is made inside a request; if the job cannot be queued, the event is
// broadcast once directly (logged) and the push is skipped.

export const REALTIME_FANOUT_QUEUE = 'realtimeFanout';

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

/** Queues the fan-out of one event. Never throws. */
export const queueFanout = async (job: FanoutJob): Promise<void> => {
  const userIds = [...new Set(job.userIds)];
  const push = job.push && job.push.userIds.length ? { userIds: [...new Set(job.push.userIds)], notice: job.push.notice } : undefined;
  if (userIds.length === 0 && !push) return;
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
