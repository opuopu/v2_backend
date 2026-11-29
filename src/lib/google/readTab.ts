import config from '../../config';
import { createSheetsClient, parseServiceAccount, type SheetsClient } from './sheetsClient';

// Built on first use so the access token is reused between calls. A missing key shows up as a sync
// error for Super Admin instead of crashing the process.
let client: SheetsClient | null = null;

export const readSheetTab = (spreadsheetId: string, tabName: string): Promise<string[][]> => {
  client ??= createSheetsClient(parseServiceAccount(config.google_service_account_json));
  return client.readTab(spreadsheetId, tabName);
};
