import { registerJob } from '../../jobs/registry';
import { PROFILE_LOG_DAYS, removeOldProfileLog } from './profile.logRetention';

// ADR 0148: deletes profile log rows older than PROFILE_LOG_DAYS for good.
const profileLogRetention = async (): Promise<void> => {
  const removed = await removeOldProfileLog();
  if (removed) console.warn(`Profile log: ${removed} rows older than ${PROFILE_LOG_DAYS} days deleted`);
};

// Nightly at 03:40 Dhaka time. The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'profileLogRetention', cron: '40 3 * * *', singleton: true, handler: profileLogRetention });
