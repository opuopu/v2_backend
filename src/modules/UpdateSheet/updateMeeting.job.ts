import { registerJob } from '../../jobs/registry';
import { sendMeetingReminders } from './updateMeeting.service';

/** ADR 0031: every minute, so a reminder lands within a minute of the 30 minute mark. */
export const MEETING_REMINDER_CRON = '* * * * *';

export const meetingReminders = async (): Promise<void> => {
  await sendMeetingReminders();
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'meetingReminders', cron: MEETING_REMINDER_CRON, singleton: true, handler: meetingReminders });
