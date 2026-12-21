import { prisma } from '../../lib/prisma';
import AppError from '../../errors/AppError';

// ADR 0078: a project's thread turns read-only 14 days after the project was delivered. Nobody can post in it after
// that; reading, meetings and their summaries stay. A project that goes back to Revision opens again, because only
// a project whose KAM status is still Delivered is locked.

export const ARCHIVE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
export const THREAD_LOCKED = `This thread is read-only. The project was delivered more than ${ARCHIVE_DAYS} days ago.`;

/** ADR 0104: a BDT order ends with its delivery, so its thread closes at once. More work is added as a new order. */
export const BDT_THREAD_CLOSED = 'This order is delivered, so its messages are closed. Add a new order for more work.';
const isBdtOrder = async (id: string) => (await prisma.project.count({ where: { id, projectKey: { startsWith: 'bdt|' } } })) > 0;

type LockInput = { id: string; status: string; workActivityAt: Date | null };

/**
 * When the project became Delivered: the latest KAM status change to Delivered the portal saw. A project that was
 * already Delivered when it was imported has no such change, so its last thread activity is used instead.
 */
export const deliveredAtOf = async (p: LockInput): Promise<Date | null> => {
  if (p.status !== 'DELIVERED') return null;
  const e = await prisma.workEvent.findFirst({
    where: {
      projectId: p.id,
      type: 'KAM_STATUS',
      meta: { path: ['to'], equals: 'DELIVERED' },
    },
    orderBy: { id: 'desc' },
    select: { createdAt: true },
  });
  return e?.createdAt ?? p.workActivityAt;
};

/** The moment the thread became (or will become) read-only, or null when it is not on that path. */
export const lockAtOf = async (p: LockInput): Promise<Date | null> => {
  const at = await deliveredAtOf(p);
  if (at && (await isBdtOrder(p.id))) return at;
  return at ? new Date(at.getTime() + ARCHIVE_DAYS * DAY_MS) : null;
};

export const isThreadLocked = async (p: LockInput, now: Date = new Date()): Promise<boolean> => {
  const at = await lockAtOf(p);
  return at !== null && at.getTime() <= now.getTime();
};

/** Throws 409 when the thread is read-only. */
export const requireThreadOpen = async (p: LockInput, now: Date = new Date()): Promise<void> => {
  if (await isThreadLocked(p, now)) throw new AppError(409, (await isBdtOrder(p.id)) ? BDT_THREAD_CLOSED : THREAD_LOCKED);
};
