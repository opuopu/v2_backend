import { prisma } from '../../lib/prisma';
import { getLeadSound, getPopupText, setLeadSound, setPopupText } from '../Notification/notification.delivery';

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

/** T-281: leadSoundAll lives in app_settings (one key per person), so the user row needs no new column. */
export const getMySettings = async (userId: string) => {
  const row = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: settingsSelect });
  return { ...row, leadSoundAll: await getLeadSound(userId), popupText: await getPopupText(userId) };
};

export const setPrivacy = (userId: string, data: { showLastSeen: boolean }) =>
  prisma.user.update({ where: { id: userId }, data: { showLastSeen: data.showLastSeen }, select: settingsSelect });

type NotificationSettings = {
  pushAllGroupMessages?: boolean;
  pushShowPreview?: boolean;
  notifySound?: boolean;
  notifyBrowser?: boolean;
  notifyPush?: boolean;
  openActivityOnLogin?: boolean;
  leadSoundAll?: boolean;
  popupText?: boolean;
};

/** ADR 0037 adds the My Work sound and browser-notification switches; ADR 0043 the Web Push switch and open Activity on login. */
export const setNotifications = async (userId: string, data: NotificationSettings) => {
  if (data.leadSoundAll !== undefined) await setLeadSound(userId, data.leadSoundAll);
  if (data.popupText !== undefined) await setPopupText(userId, data.popupText);
  const row = await prisma.user.update({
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
  return { ...row, leadSoundAll: await getLeadSound(userId), popupText: await getPopupText(userId) };
};
