import { prisma } from '../../lib/prisma';

// The caller's own chat settings: last seen (T-144) and push notifications (T-148, ADR 0029).
// Each route changes only the caller's row.

const settingsSelect = {
  showLastSeen: true,
  pushAllGroupMessages: true,
  pushShowPreview: true,
  notifySound: true,
  notifyBrowser: true,
  notifyPush: true,
  openActivityOnLogin: true,
} as const;

export const getMySettings = (userId: string) => prisma.user.findUniqueOrThrow({ where: { id: userId }, select: settingsSelect });

export const setPrivacy = (userId: string, data: { showLastSeen: boolean }) =>
  prisma.user.update({ where: { id: userId }, data: { showLastSeen: data.showLastSeen }, select: settingsSelect });

type NotificationSettings = {
  pushAllGroupMessages?: boolean;
  pushShowPreview?: boolean;
  notifySound?: boolean;
  notifyBrowser?: boolean;
  notifyPush?: boolean;
  openActivityOnLogin?: boolean;
};

/** ADR 0037 adds the My Work sound and browser-notification switches; ADR 0043 the Web Push switch and open Activity on login. */
export const setNotifications = (userId: string, data: NotificationSettings) =>
  prisma.user.update({
    where: { id: userId },
    data: {
      pushAllGroupMessages: data.pushAllGroupMessages,
      pushShowPreview: data.pushShowPreview,
      notifySound: data.notifySound,
      notifyBrowser: data.notifyBrowser,
      notifyPush: data.notifyPush,
      openActivityOnLogin: data.openActivityOnLogin,
    },
    select: settingsSelect,
  });
