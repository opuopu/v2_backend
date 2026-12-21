import config from '../../config';
import { registerJob } from '../../jobs/registry';
import { readSheetTab as readTab } from '../../lib/google/readTab';
import { autoImportNew } from '../Work/work.kamImport';
import { runStatusSyncInSlot } from './kam.status';

// ADR 0107: the one automatic KAM run, every 10 minutes. First the statuses, dates and amounts of what the portal has
// (the same as "Update order statuses"), then new orders: into the thread of the team their Delivered By names, or a new
// thread for a new client. On only with KAM_AUTO_SYNC=true; every manual way in stays.
export const KAM_AUTO_CRON = '*/10 * * * *';

/** What the last run logged as skipped, so the same rows are not written again every 10 minutes. */
let lastSkipped = '';

export const kamAutoSync = async (): Promise<void> => {
  // A Super Admin who has just synced holds the shared slot: that sync counts, and new orders are still looked for.
  const statuses = await runStatusSyncInSlot({ readTab }, { trigger: 'SCHEDULE' });
  if (statuses.status === 'failed') return console.warn('KAM auto sync failed:', statuses.message);
  if (statuses.status === 'no-source') return;
  const out = await autoImportNew();
  if (out.status === 'failed') return console.warn('KAM auto sync could not look for new orders:', out.message);
  if (out.status !== 'done') return;
  const list = out.skipped.map((s) => `  ${s.key}: ${s.reason}`).join('\n');
  if (out.created === 0 && out.joined === 0 && list === lastSkipped) return;
  lastSkipped = list;
  console.warn(`KAM auto sync: ${out.created} new threads, ${out.joined} orders joined their team's thread, ${out.closed} delivered or cancelled left out, ${out.skipped.length} skipped${list ? `\n${list}` : ''}`);
};

// The worker imports this file, so the job registers there and nowhere else.
if (config.kam_auto_sync) registerJob({ name: 'kamAutoSync', cron: KAM_AUTO_CRON, singleton: true, handler: kamAutoSync });
