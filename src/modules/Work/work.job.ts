import { registerJob } from '../../jobs/registry';
import { sendProjectMeetingReminders } from './work.extras';
import { sendWaitingAlerts } from './work.waiting';

/** ADR 0033: every minute, so a reminder lands within a minute of the 30 minute mark. */
export const MEETING_REMINDER_CRON = '* * * * *';

export const meetingReminders = async (): Promise<void> => {
  await sendProjectMeetingReminders();
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'meetingReminders', cron: MEETING_REMINDER_CRON, singleton: true, handler: meetingReminders });

/** ADR 0037: every minute, items left New past the admin threshold alert their Lead and Manager once. */
export const waitingAlerts = async (): Promise<void> => {
  await sendWaitingAlerts();
};

registerJob({ name: 'workWaitingAlerts', cron: '* * * * *', singleton: true, handler: waitingAlerts });
