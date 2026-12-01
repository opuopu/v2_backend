import type { PgBoss } from 'pg-boss';
import config from '../../config';
import { registerJob } from '../../jobs/registry';
import { prisma } from '../../lib/prisma';
import { broadcastStrict } from '../../lib/realtime';
import { deleteObject } from '../../lib/storage';
import { reconcileProjectGroups } from '../Conversation/projectGroup';
import type { ChatPublishJob } from './chatPublish';
import {
  ARCHIVE_AFTER_DAYS,
  CHAT_CLEANUP_CRON,
  CHAT_PUBLISH_DEAD_QUEUE,
  CHAT_PUBLISH_QUEUE,
  EDIT_RETENTION_DAYS,
} from './message.constant';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Daily: erases old edit history, removes files of long-deleted messages, archives groups quiet for 60 days. */
export const chatCleanup = async (
  now: Date = new Date(),
): Promise<{ editsErased: number; archived: number; filesRemoved: number }> => {
  const editsErased = (
    await prisma.messageEdit.deleteMany({ where: { editedAt: { lt: new Date(now.getTime() - EDIT_RETENTION_DAYS * DAY_MS) } } })
  ).count;
  const cutoff = new Date(now.getTime() - ARCHIVE_AFTER_DAYS * DAY_MS);
  const archived = (
    await prisma.conversation.updateMany({
      where: {
        type: { not: 'DIRECT' },
        isArchived: false,
        OR: [{ lastMessageAt: { lt: cutoff } }, { lastMessageAt: null, createdAt: { lt: cutoff } }],
      },
      data: { isArchived: true },
    })
  ).count;

  // Files of messages deleted more than 90 days ago leave S3. A file that fails stays for the next run.
  const old = await prisma.messageAttachment.findMany({
    where: { message: { deletedAt: { lt: new Date(now.getTime() - EDIT_RETENTION_DAYS * DAY_MS) } } },
    select: { id: true, fileKey: true },
    take: 200,
  });
  let filesRemoved = 0;
  for (const file of old) {
    try {
      await deleteObject(file.fileKey);
      await prisma.messageAttachment.delete({ where: { id: file.id } });
      filesRemoved += 1;
    } catch (err) {
      console.warn('Chat file removal failed', file.fileKey, (err as Error).message);
    }
  }
  return { editsErased, archived, filesRemoved };
};

// ADR 0052: chat jobs exist only while chat is on.
if (config.chat_enabled) {
  registerJob({
    name: 'chatCleanup',
    cron: CHAT_CLEANUP_CRON,
    singleton: true,
    handler: async () => {
      await chatCleanup();
    },
  });

  // Daily at 04:00 (Asia/Dhaka): project groups follow leaders who changed and people who were blocked.
  registerJob({
    name: 'projectGroupReconcile',
    cron: '0 4 * * *',
    singleton: true,
    handler: async () => {
      await reconcileProjectGroups();
    },
  });
}

/** The retry queue for failed publishes. After the last retry a job lands in the dead-letter queue. */
export const startChatPublishWorker = async (boss: PgBoss): Promise<void> => {
  await boss.createQueue(CHAT_PUBLISH_DEAD_QUEUE);
  await boss.createQueue(CHAT_PUBLISH_QUEUE, { deadLetter: CHAT_PUBLISH_DEAD_QUEUE });
  // ADR 0051: one job per fetch (a failed broadcast retries only itself), four side by side, polled every 0.5 s.
  await boss.work<ChatPublishJob>(CHAT_PUBLISH_QUEUE, { batchSize: 1, localConcurrency: 4, pollingIntervalSeconds: 0.5 }, async (jobs) => {
    for (const job of jobs) await broadcastStrict(job.data.userIds, job.data.event);
  });
};
