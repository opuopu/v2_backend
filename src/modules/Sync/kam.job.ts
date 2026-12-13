import { registerJob } from '../../jobs/registry';
import { readSheetTab as readTab } from '../../lib/google/readTab';
import { runStatusSyncInSlot } from './kam.status';

// ADR 0058 §4: the 2-minute full sync is gone. The worker checks every minute and runs the status sync only
// when the shared 5-minute slot is free, so a manual "Sync status now" pushes the next run back.
export const KAM_STATUS_CRON = '* * * * *';

export const kamStatusSync = async (): Promise<void> => {
  const outcome = await runStatusSyncInSlot({ readTab }, { trigger: 'SCHEDULE' });
  if (outcome.status === 'failed') console.warn('KAM status sync failed:', outcome.message);
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'kamStatusSync', cron: KAM_STATUS_CRON, singleton: true, handler: kamStatusSync });
