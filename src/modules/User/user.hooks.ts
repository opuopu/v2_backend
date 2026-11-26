/**
 * Called after a block or delete has committed. A later task (T-018) closes the person's realtime
 * connections here; until then it does nothing. The session version bump already refuses their
 * next HTTP request.
 */
export const disconnectUser = async (_userId: string): Promise<void> => {};
