import { registerJob } from '../../jobs/registry';
import { clearAllStations } from './station.service';

/** Shifts change at 07:00, 15:00 and 23:00 Dhaka time; stations start empty each time. */
export const SHIFT_RESET_CRON = '0 7,15,23 * * *';

export const shiftReset = async (): Promise<void> => {
  await clearAllStations();
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'shiftReset', cron: SHIFT_RESET_CRON, singleton: true, handler: shiftReset });
