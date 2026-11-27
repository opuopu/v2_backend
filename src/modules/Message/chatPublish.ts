import { enqueueWithData } from '../../lib/jobQueue';
import { broadcastStrict } from '../../lib/realtime';
import { CHAT_PUBLISH_QUEUE } from './message.constant';

export type ChatPublishJob = { userIds: string[]; event: unknown };

/**
 * Pushes a chat event to the named users after the database change has committed. If Centrifugo
 * is down the event goes to a pg-boss job that retries with back-off. The message itself is
 * already saved, so nothing is lost, and clients also catch up by cursor.
 */
export const publishChat = async (userIds: string[], event: unknown): Promise<void> => {
  if (userIds.length === 0) return;
  try {
    await broadcastStrict(userIds, event);
  } catch (err) {
    console.warn('Chat publish failed, queued for retry', (err as Error).message);
    try {
      await enqueueWithData(CHAT_PUBLISH_QUEUE, { userIds, event } satisfies ChatPublishJob, {
        retryLimit: 5,
        retryDelay: 10,
        retryBackoff: true,
      });
    } catch (queueErr) {
      console.error('Chat publish retry could not be queued', (queueErr as Error).message);
    }
  }
};
