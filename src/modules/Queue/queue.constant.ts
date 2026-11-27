export const KEY_PREFIX = 'QU';
export const KEY_ATTEMPTS = 5;

/** The same client and service line cannot be requested again within this time. */
export const DUPLICATE_WINDOW_MS = 5 * 60 * 60 * 1000;

/** Every 2 hours, Asia/Dhaka. */
export const QUEUE_CLEANUP_CRON = '0 */2 * * *';
