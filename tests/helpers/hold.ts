import { randomUUID } from 'crypto';
import type { PrismaClient } from '../../generated/prisma/client';

// T-279 / ADR 0060 §5.3: a Sales member lists only the projects of profiles they hold now. Older Work tests that
// read a Sales member's list or counts give that member an open hold on the test profile.

/** Gives the user an open hold on the profile (with its own shift and session). Returns the shift id for cleanup. */
export const holdProfile = async (db: PrismaClient, userId: string, profileId: string): Promise<string> => {
  const now = new Date();
  // One open session per user (partial unique index): reuse it when the user already has one.
  const open = await db.shiftSession.findFirst({ where: { userId, endedAt: null }, select: { id: true, shiftId: true } });
  const shiftId = open?.shiftId ?? (await db.shift.create({ data: { name: `Test hold shift ${randomUUID()}`, startTime: '00:00', endTime: '23:59' }, select: { id: true } })).id;
  const sessionId = open?.id ?? (await db.shiftSession.create({ data: { userId, shiftId, startedAt: now, plannedEndAt: new Date(now.getTime() + 12 * 3600_000) }, select: { id: true } })).id;
  await db.profileHold.create({ data: { profileId, userId, shiftId, shiftSessionId: sessionId, startedAt: now } });
  return shiftId;
};

/** Removes the holds, sessions and shifts made by `holdProfile`. Call before deleting the users or profiles. */
export const dropHolds = async (db: PrismaClient, userIds: string[], shiftIds: string[]): Promise<void> => {
  await db.profileHold.deleteMany({ where: { userId: { in: userIds } } });
  await db.shiftSession.deleteMany({ where: { userId: { in: userIds } } });
  if (shiftIds.length) await db.shift.deleteMany({ where: { id: { in: shiftIds } } });
};
