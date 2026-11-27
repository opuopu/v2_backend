import { disconnect } from '../../lib/realtime';

/**
 * Called after a block or delete has committed. Closes the person's realtime connections. The
 * session version bump already refuses their next HTTP request.
 */
export const disconnectUser = async (userId: string): Promise<void> => {
  await disconnect(userId);
};
