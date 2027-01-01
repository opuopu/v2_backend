import config from '../../config';
import { createSheetsClient, parseServiceAccount, type SheetsClient } from './sheetsClient';

// Built on first use so the access token is reused between calls. A missing key shows up as a sync
// error for Super Admin instead of crashing the process.
let client: SheetsClient | null = null;

const sheets = (): SheetsClient => (client ??= createSheetsClient(parseServiceAccount(config.google_service_account_json)));

export const readSheetTab = (spreadsheetId: string, tabName: string): Promise<string[][]> => sheets().readTab(spreadsheetId, tabName);

/** ADR 0151: dropdown options, single-cell reads and writes for the Delivered By write-back. */
export const sheetCells = {
  listOptions: (spreadsheetId: string, tabName: string, columnIndex: number) => sheets().listOptions(spreadsheetId, tabName, columnIndex),
  readCells: (spreadsheetId: string, tabName: string, cells: string[]) => sheets().readCells(spreadsheetId, tabName, cells),
  writeCells: (spreadsheetId: string, tabName: string, cells: { cell: string; value: string }[]) => sheets().writeCells(spreadsheetId, tabName, cells),
};
