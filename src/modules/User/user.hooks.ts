import { prisma } from '../../lib/prisma';
import { disconnect } from '../../lib/realtime';

/**
 * Called after a block or delete has committed. Closes the person's realtime connections and
 * removes their browsers' push subscriptions (ADR 0029). The session version bump already refuses
 * their next HTTP request. The push worker also skips anyone who is not active.
 */
export const disconnectUser = async (userId: string): Promise<void> => {
  await disconnect(userId);
  try {
    await prisma.pushSubscription.deleteMany({ where: { userId } });
  } catch (err) {
    console.warn('Push subscriptions not removed', (err as Error).message);
  }
};
