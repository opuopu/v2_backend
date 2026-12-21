import config from '../../config';
import { registerJob } from '../../jobs/registry';
import { readSheetTab as readTab } from '../../lib/google/readTab';
import { autoImportNew } from '../Work/work.kamImport';
import { runStatusSyncInSlot } from './kam.status';

// ADR 0058 §4: the 2-minute full sync is gone. The worker checks every minute and runs the status sync only
// when the shared 5-minute slot is free, so a manual "Sync status now" pushes the next run back.
export const KAM_STATUS_CRON = '* * * * *';

export const kamStatusSync = async (): Promise<void> => {
  const outcome = await runStatusSyncInSlot({ readTab }, { trigger: 'SCHEDULE' });
  if (outcome.status === 'failed') console.warn('KAM status sync failed:', outcome.message);
};

// The worker imports this file, so the job registers there and nowhere else.
// ADR 0082: off unless KAM_AUTO_SYNC=true. Projects come in through Import from KAM, each project has its own
// Sync from KAM, and Super Admin has "Sync status now"; nothing needs the sheet read every 5 minutes.
if (config.kam_auto_sync) registerJob({ name: 'kamStatusSync', cron: KAM_STATUS_CRON, singleton: true, handler: kamStatusSync });

// ADR 0103: new projects come in by themselves as well. Off unless KAM_AUTO_IMPORT=true; Import from KAM stays as
// the manual way in for Sales and Managers when this is off or the sheet could not be read.
export const KAM_AUTO_IMPORT_CRON = '*/10 * * * *';

/** What the last run logged as skipped, so the same rows are not written again every 10 minutes. */
let lastSkipped = '';

export const kamAutoImport = async (): Promise<void> => {
  const out = await autoImportNew();
  if (out.status === 'failed') return console.warn('KAM auto import failed:', out.message);
  if (out.status !== 'done') return;
  const list = out.skipped.map((s) => `  ${s.key}: ${s.reason}`).join('\n');
  if (out.created === 0 && list === lastSkipped) return;
  lastSkipped = list;
  console.warn(`KAM auto import: ${out.created} created, ${out.closed} delivered or cancelled left out, ${out.skipped.length} skipped${list ? `\n${list}` : ''}`);
};

if (config.kam_auto_import) registerJob({ name: 'kamAutoImport', cron: KAM_AUTO_IMPORT_CRON, singleton: true, handler: kamAutoImport });
