import { prisma } from '../../lib/prisma';

// The caller's own chat settings: last seen (T-144) and push notifications (T-148, ADR 0029).
// Each route changes only the caller's row.

const settingsSelect = { showLastSeen: true, pushAllGroupMessages: true, pushShowPreview: true } as const;

export const getMySettings = (userId: string) => prisma.user.findUniqueOrThrow({ where: { id: userId }, select: settingsSelect });

export const setPrivacy = (userId: string, data: { showLastSeen: boolean }) =>
  prisma.user.update({ where: { id: userId }, data: { showLastSeen: data.showLastSeen }, select: settingsSelect });

export const setNotifications = (userId: string, data: { pushAllGroupMessages?: boolean; pushShowPreview?: boolean }) =>
  prisma.user.update({
    where: { id: userId },
    data: { pushAllGroupMessages: data.pushAllGroupMessages, pushShowPreview: data.pushShowPreview },
    select: settingsSelect,
  });
