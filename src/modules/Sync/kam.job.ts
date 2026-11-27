import { registerJob } from '../../jobs/registry';
import { createSheetsClient, parseServiceAccount, type SheetsClient } from '../../lib/google/sheetsClient';
import config from '../../config';
import { runKamSync } from './kam.sync';

/** Every 2 minutes (KAM-03). A singleton job never overlaps itself. */
export const KAM_SYNC_CRON = '*/2 * * * *';

// Built on first use so the access token is reused between runs. A missing key shows up as a
// sync error for Super Admin instead of crashing the worker.
let client: SheetsClient | null = null;
const readTab = (spreadsheetId: string, tabName: string): Promise<string[][]> => {
  client ??= createSheetsClient(parseServiceAccount(config.google_service_account_json));
  return client.readTab(spreadsheetId, tabName);
};

export const kamSync = async (): Promise<void> => {
  const outcome = await runKamSync({ readTab });
  if (outcome.status === 'failed') console.warn('KAM sync failed:', outcome.message);
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({ name: 'kamSync', cron: KAM_SYNC_CRON, singleton: true, handler: kamSync });
