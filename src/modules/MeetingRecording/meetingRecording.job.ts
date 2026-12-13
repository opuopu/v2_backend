import { registerJob } from '../../jobs/registry';
import { sendMissingRecordingReminders } from './meetingRecording.service';

// T-316 / ADR 0063: every morning at 09:00 (Asia/Dhaka), past meetings with no recording remind once.
export const MISSING_RECORDING_CRON = '0 9 * * *';

registerJob({
  name: 'meetingRecordingReminders',
  cron: MISSING_RECORDING_CRON,
  singleton: true,
  handler: async () => {
    await sendMissingRecordingReminders();
  },
});
