import { registerJob } from '../../jobs/registry';
import { deleteOldNotifications } from './notification.service';

// ADR 0047: daily at 04:45 (Asia/Dhaka), notifications older than 90 days go. Work history is not touched.
registerJob({
  name: 'notificationRetention',
  cron: '45 4 * * *',
  singleton: true,
  handler: async () => {
    await deleteOldNotifications();
  },
});
