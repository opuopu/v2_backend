import { registerJob } from '../../jobs/registry';
import { runShiftMinuteJob } from './shiftAuto.service';

/** T-278: every minute, auto release 30 minutes after a shift's end and the Nobody holding alerts. */
export const SHIFT_MINUTE_CRON = '* * * * *';

export const shiftMinute = async (): Promise<void> => {
  await runShiftMinuteJob(new Date());
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'shiftMinute', cron: SHIFT_MINUTE_CRON, singleton: true, handler: shiftMinute });
