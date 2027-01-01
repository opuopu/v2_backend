import { prisma } from '../../lib/prisma';

// ADR 0148: the profile log keeps PROFILE_LOG_DAYS days. The Profiles page and My Team show only those days, and each
// night this job deletes older profile audit rows for good. Only rows with entity PROFILE are touched.

export const PROFILE_LOG_DAYS = 60;
const DAY = 86_400_000;
/** Rows deleted in one statement, so one run never holds a long lock. */
const BATCH = 5000;

/** The oldest moment the log still shows. */
export const profileLogCutoff = (now: Date): Date => new Date(now.getTime() - PROFILE_LOG_DAYS * DAY);

/** Deletes profile log rows older than PROFILE_LOG_DAYS. Returns how many went. */
export const removeOldProfileLog = async (now: Date = new Date()): Promise<number> => {
  const before = profileLogCutoff(now);
  let removed = 0;
  for (;;) {
    const n = await prisma.$executeRaw`
      DELETE FROM "audit_logs" WHERE "id" IN (
        SELECT "id" FROM "audit_logs" WHERE "entity" = 'PROFILE' AND "createdAt" < ${before} LIMIT ${BATCH}
      )`;
    removed += n;
    if (n < BATCH) return removed;
  }
};
