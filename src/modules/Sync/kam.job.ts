import config from '../../config';
import { registerJob } from '../../jobs/registry';
import { readSheetTab as readTab, sheetCells as cells } from '../../lib/google/readTab';
import { runKamSync } from './kam.run';

// ADR 0107 / ADR 0120: the automatic KAM sync, every 10 minutes (runKamSync, the same as Update order statuses and the
// webhook). On only with KAM_AUTO_SYNC=true; every manual way in stays.
export const KAM_AUTO_CRON = '*/10 * * * *';

export const kamAutoSync = async (): Promise<void> => {
  // A Super Admin who has just synced holds the shared slot: that sync counts, and new orders are still looked for.
  const { outcome } = await runKamSync({ readTab, cells }, { trigger: 'SCHEDULE', importWhenBusy: true });
  if (outcome.status === 'failed') console.warn('KAM auto sync failed:', outcome.message);
};

// The worker imports this file, so the job registers there and nowhere else.
if (config.kam_auto_sync) registerJob({ name: 'kamAutoSync', cron: KAM_AUTO_CRON, singleton: true, handler: kamAutoSync });
