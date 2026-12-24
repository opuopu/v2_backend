export const MESSAGE_MAX_LENGTH = 4000;
export const MESSAGES_PER_MINUTE = 30;
/** ADR 0119: one chat, every member together. */
export const THREAD_MESSAGES_PER_MINUTE = 60;
export const PAGE_SIZE = 50;
export const AROUND_SIDE = 25;
export const CHANGES_LIMIT = 200;

export const EDIT_RETENTION_DAYS = 90;
export const ARCHIVE_AFTER_DAYS = 60;

export const CHAT_PUBLISH_QUEUE = 'chatPublishRetry';
export const CHAT_PUBLISH_DEAD_QUEUE = 'chatPublishDead';
export const CHAT_CLEANUP_CRON = '30 3 * * *';
export const MAX_PINS = 10;
