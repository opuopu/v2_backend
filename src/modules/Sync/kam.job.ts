import { registerJob } from '../../jobs/registry';
import { readSheetTab as readTab } from '../../lib/google/readTab';
import { runKamSync } from './kam.sync';

/** Every 2 minutes (KAM-03). A singleton job never overlaps itself. */
export const KAM_SYNC_CRON = '*/2 * * * *';

export const kamSync = async (): Promise<void> => {
  const outcome = await runKamSync({ readTab });
  if (outcome.status === 'failed') console.warn('KAM sync failed:', outcome.message);
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'kamSync', cron: KAM_SYNC_CRON, singleton: true, handler: kamSync });
