import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from './notification.constant';

// ADR 0060 §5.4 (T-281): how loud each notice is for each person.
// normal: sound, browser notice and Web Push as the person's own settings allow.
// silent: the row, the unread count and the live list update only; no sound and no Web Push (a Lead's default).
// escalation: always loud; the only kind a Manager gets.

export const DELIVERY = { NORMAL: 'normal', SILENT: 'silent', ESCALATION: 'escalation' } as const;
export type Delivery = (typeof DELIVERY)[keyof typeof DELIVERY];

/** Notices that reach Managers and are loud for Leads. Later tasks (Phase 3 ticket escalations) add their types here. */
export const ESCALATION_TYPES: string[] = [NOTIFICATION_TYPE.WORK_WAITING, NOTIFICATION_TYPE.NOBODY_HOLDING, NOTIFICATION_TYPE.TICKET_ESCALATED];
export const isEscalationType = (type: string): boolean => ESCALATION_TYPES.includes(type);

/** The default class of a notice for whoever the caller did not classify. */
export const defaultDelivery = (type: string): Delivery => (isEscalationType(type) ? DELIVERY.ESCALATION : DELIVERY.NORMAL);

/** app_settings key of one person's "Play sound for every notification" (Leads). Absent means off. */
export const LEAD_SOUND_PREFIX = 'notify.leadSoundAll.';
export const leadSoundKey = (userId: string) => `${LEAD_SOUND_PREFIX}${userId}`;

type Db = Pick<Prisma.TransactionClient, 'appSetting'>;

/** Of these people, who turned "Play sound for every notification" on. */
export const leadSoundOnAmong = async (db: Db, userIds: string[]): Promise<Set<string>> => {
  if (userIds.length === 0) return new Set();
  const rows = await db.appSetting.findMany({ where: { key: { in: userIds.map(leadSoundKey) } }, select: { key: true, value: true } });
  return new Set(rows.filter((r) => r.value === true).map((r) => r.key.slice(LEAD_SOUND_PREFIX.length)));
};

export const getLeadSound = async (userId: string, db: Db = prisma): Promise<boolean> => (await leadSoundOnAmong(db, [userId])).has(userId);

/** On-screen notification: app_settings key of one person's "Show message text in pop-ups". Absent means on. */
export const popupTextKey = (userId: string) => `notify.popupText.${userId}`;

export const getPopupText = async (userId: string, db: Db = prisma): Promise<boolean> =>
  (await db.appSetting.findUnique({ where: { key: popupTextKey(userId) }, select: { value: true } }))?.value !== false;

/** Changes only the caller's own key. */
export const setPopupText = async (userId: string, on: boolean, db: Db = prisma): Promise<boolean> => {
  const key = popupTextKey(userId);
  await db.appSetting.upsert({ where: { key }, create: { key, value: on, updatedById: userId }, update: { value: on, updatedById: userId } });
  return on;
};

/** Changes only the caller's own key. */
export const setLeadSound = async (userId: string, on: boolean, db: Db = prisma): Promise<boolean> => {
  const key = leadSoundKey(userId);
  await db.appSetting.upsert({ where: { key }, create: { key, value: on, updatedById: userId }, update: { value: on, updatedById: userId } });
  return on;
};
