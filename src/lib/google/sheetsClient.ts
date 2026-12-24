import crypto from 'crypto';
import { z } from 'zod';
import { isWebUrl } from '../webUrl';
import { OPTIONAL_HEADERS } from './headers';

// Reads one tab of a Google Sheet with a read-only service account. No Google library: the access
// token is a signed JWT exchanged at Google's token endpoint, and the data comes from one REST call, plus one for the
// links hidden behind words in the Instruction Sheet column.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';

const credentialsSchema = z.object({
  client_email: z.string().email(),
  private_key: z.string().min(1),
});
export type ServiceAccount = z.infer<typeof credentialsSchema>;

export class SheetsError extends Error {}
/** Google answered 403: the sheet is not shared with the service account. The message is safe to show. */
export class SheetNotSharedError extends SheetsError {}

export const notSharedMessage = (email: string): string => `The KAM sheet is not shared with the portal. Share it as Viewer with ${email}, then try again.`;

/** Parses the key from GOOGLE_SERVICE_ACCOUNT_JSON. The message never contains the key. */
export const parseServiceAccount = (json: string | null | undefined): ServiceAccount => {
  if (!json) throw new SheetsError('GOOGLE_SERVICE_ACCOUNT_JSON is not set');
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new SheetsError('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON');
  }
  const parsed = credentialsSchema.safeParse(raw);
  if (!parsed.success) throw new SheetsError('GOOGLE_SERVICE_ACCOUNT_JSON must have client_email and private_key');
  return parsed.data;
};

const b64url = (input: Buffer | string): string => Buffer.from(input).toString('base64url');

const signAssertion = (account: ServiceAccount, nowSeconds: number): string => {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: account.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), account.private_key);
  return `${header}.${claims}.${b64url(signature)}`;
};

export type SheetsClient = {
  /** Every row of the tab as formatted text, header row first. */
  readTab: (spreadsheetId: string, tabName: string) => Promise<string[][]>;
};

type LinkCell = {
  hyperlink?: string;
  textFormatRuns?: { format?: { link?: { uri?: string } } }[];
  chipRuns?: { chip?: { richLinkProperties?: { uri?: string } } }[];
};
const LINK_FIELDS = 'sheets.data.rowData.values(hyperlink,textFormatRuns.format.link.uri,chipRuns.chip.richLinkProperties.uri)';

/** The address behind a cell's words: a link on the cell, on part of its text, or a file chip. */
const linkOf = (c: LinkCell | undefined): string | null =>
  [c?.hyperlink, ...(c?.textFormatRuns ?? []).map((r) => r.format?.link?.uri), ...(c?.chipRuns ?? []).map((r) => r.chip?.richLinkProperties?.uri)].find((u) => isWebUrl(u)) ?? null;

/** 0 is A, 26 is AA. */
const columnName = (index: number): string => (index < 26 ? '' : columnName(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26));

type Deps = { fetchFn?: typeof fetch; now?: () => number };

export const createSheetsClient = (account: ServiceAccount, deps: Deps = {}): SheetsClient => {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? Date.now;
  let token: { value: string; expiresAt: number } | null = null;

  const accessToken = async (): Promise<string> => {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    const res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signAssertion(account, Math.floor(now() / 1000)),
      }),
    });
    if (!res.ok) throw new SheetsError(`Google sign-in failed (${res.status})`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new SheetsError('Google sign-in returned no token');
    token = { value: body.access_token, expiresAt: now() + (body.expires_in ?? 3600) * 1000 };
    return token.value;
  };

  return {
    async readTab(spreadsheetId, tabName) {
      const range = encodeURIComponent(`'${tabName.replace(/'/g, "''")}'`);
      const url = `${SHEETS_URL}/${encodeURIComponent(spreadsheetId)}/values/${range}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`;
      const res = await fetchFn(url, { headers: { Authorization: `Bearer ${await accessToken()}` } });
      if (res.status === 403) throw new SheetNotSharedError(notSharedMessage(account.client_email));
      if (res.status === 404) throw new SheetsError('The sheet or tab cannot be found (404); check the link and the tab name');
      if (!res.ok) throw new SheetsError(`Google Sheets returned ${res.status}`);
      const body = (await res.json()) as { values?: unknown[][] };
      const rows = (body.values ?? []).map((row) => row.map((cell) => String(cell ?? '')));

      const at = (rows[0] ?? []).findIndex((h) => h.replace(/\s+/g, ' ').trim().toLowerCase() === OPTIONAL_HEADERS.instructionUrl.toLowerCase());
      const wordsOnly = (row: string[]) => !!row[at]?.trim() && !isWebUrl(row[at]);
      if (at < 0 || !rows.slice(1).some(wordsOnly)) return rows;
      // The words still work without their links, so a failure here never stops the read.
      try {
        const column = columnName(at);
        const ask = new URLSearchParams({ ranges: `'${tabName.replace(/'/g, "''")}'!${column}:${column}`, fields: LINK_FIELDS });
        const linkRes = await fetchFn(`${SHEETS_URL}/${encodeURIComponent(spreadsheetId)}?${ask}`, { headers: { Authorization: `Bearer ${await accessToken()}` } });
        if (!linkRes.ok) throw new SheetsError(`Google Sheets returned ${linkRes.status}`);
        const found = (await linkRes.json()) as { sheets?: { data?: { rowData?: { values?: LinkCell[] }[] }[] }[] };
        const cells = found.sheets?.[0]?.data?.[0]?.rowData ?? [];
        rows.forEach((row, i) => {
          const link = i > 0 && wordsOnly(row) ? linkOf(cells[i]?.values?.[0]) : null;
          if (link) row[at] = link;
        });
      } catch (err) {
        console.warn('Reading the Instruction Sheet links failed', (err as Error).message);
      }
      return rows;
    },
  };
};
