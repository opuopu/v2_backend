import { registerJob } from '../../jobs/registry';
import { prisma } from '../../lib/prisma';
import { deleteExpiredRateLimitCounters } from '../../lib/pgRateLimitStore';

/** Removes login rate-limit counters whose window has ended (ADR 0015). */
export const rateLimitCleanup = async (): Promise<void> => {
  await deleteExpiredRateLimitCounters(prisma);
};

// Hourly. The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'rateLimitCleanup', cron: '23 * * * *', singleton: true, handler: rateLimitCleanup });
