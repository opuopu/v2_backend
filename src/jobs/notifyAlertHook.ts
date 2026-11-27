import { prisma } from '../lib/prisma';
import { NOTIFICATION_TYPE } from '../modules/Notification/notification.constant';
import { notifyNow } from '../modules/Notification/notification.service';
import { consoleAlertHook, type AlertHook } from './alert';

/** Logs the failure, then tells every active Super Admin. A failed alert never breaks the job. */
export const notifyAlertHook: AlertHook = {
  async jobFailedRepeatedly(jobName, failures, error) {
    await consoleAlertHook.jobFailedRepeatedly(jobName, failures, error);
    try {
      const admins = await prisma.user.findMany({
        where: { systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      await notifyNow(
        admins.map((a) => a.id),
        NOTIFICATION_TYPE.JOB_FAILED,
        { jobName, failures },
      );
    } catch (err) {
      console.error('Could not notify Super Admins of a job failure', err);
    }
  },
};
