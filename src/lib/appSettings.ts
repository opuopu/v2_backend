import type { Prisma } from '../../generated/prisma/client';
import { prisma } from './prisma';

// ADR 0037: admin-changed settings kept in app_settings, one JSON value per key.

export const WAITING_HOURS_KEY = 'work.waitingHours';
export const WAITING_HOURS_DEFAULT = 4;
export const WAITING_HOURS_MIN = 1;
export const WAITING_HOURS_MAX = 72;

/** Hours an item may stay New before its Lead and Manager are alerted. A missing or broken value falls back to 4. */
export const getWaitingHours = async (db: Pick<Prisma.TransactionClient, 'appSetting'> = prisma): Promise<number> => {
  const row = await db.appSetting.findUnique({ where: { key: WAITING_HOURS_KEY }, select: { value: true } });
  const n = typeof row?.value === 'number' ? row.value : NaN;
  return Number.isInteger(n) && n >= WAITING_HOURS_MIN && n <= WAITING_HOURS_MAX ? n : WAITING_HOURS_DEFAULT;
};

export const setWaitingHours = async (hours: number, byId: string): Promise<number> => {
  await prisma.appSetting.upsert({
    where: { key: WAITING_HOURS_KEY },
    create: { key: WAITING_HOURS_KEY, value: hours, updatedById: byId },
    update: { value: hours, updatedById: byId },
  });
  return hours;
};
