import { registerJob } from '../../jobs/registry';
import { sendDeadlineAlerts } from './project.alerts';

/** Every 10 minutes, so an alert lands within 10 minutes of the 24 hour and 2 hour marks. */
export const DEADLINE_ALERT_CRON = '*/10 * * * *';

export const deadlineAlerts = async (): Promise<void> => {
  await sendDeadlineAlerts();
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'deadlineAlerts', cron: DEADLINE_ALERT_CRON, singleton: true, handler: deadlineAlerts });
