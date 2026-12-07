import { registerJob } from '../../jobs/registry';
import { runSystemTickets } from './ticket.system';
import { runTicketTimerJob } from './ticket.timer.service';

/** T-291: every minute, the ticket reminders and escalations that fell due. T-298: first, the system tickets open and close. */
export const TICKET_TIMER_CRON = '* * * * *';

export const ticketTimers = async (): Promise<void> => {
  const now = new Date();
  await runSystemTickets(now);
  await runTicketTimerJob(now);
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'ticketTimers', cron: TICKET_TIMER_CRON, singleton: true, handler: ticketTimers });
