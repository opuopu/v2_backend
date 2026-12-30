import config from '../../../config';
import { matchZoomMeeting, transcriptFileOf, type ZoomMeeting } from './meetingSummary.utils';

// ADR 0141 §4: a Zoom Server-to-Server OAuth app. The token is kept in memory only until it expires and is never
// stored or logged; errors carry a status code only (a Zoom error body is never read into a message).
// The worker lists the account's cloud recordings around the meeting date, matches the saved share link and
// downloads the TRANSCRIPT (VTT) file with the token in the Authorization header.

export const ZOOM_OAUTH_URL = 'https://zoom.us/oauth/token';
export const ZOOM_API = 'https://api.zoom.us/v2';
const TIMEOUT_MS = 30_000;
const DAY = 24 * 60 * 60 * 1000;
/** Days searched on each side of the meeting's scheduled date (meetings start late, or are rescheduled). */
export const SEARCH_DAYS = 3;
const MAX_PAGES = 10;
/** A transcript bigger than this is not a meeting we can summarise. */
const MAX_VTT_BYTES = 5 * 1024 * 1024;

/** Why the transcript could not be read. NOT_ZOOM: not set up, not a Zoom link, not found or not allowed. */
export class ZoomError extends Error {
  constructor(
    readonly reason: 'NOT_ZOOM' | 'NO_TRANSCRIPT' | 'FAILED',
    readonly statusCode: number | null = null,
  ) {
    super(`Zoom: ${reason}${statusCode ? ` (${statusCode})` : ''}`);
    this.name = 'ZoomError';
  }
}

let fetchImpl: typeof fetch = (...a) => fetch(...a);
let token: { value: string; expiresAt: number } | null = null;

/** Tests swap in a fake fetch; null puts the real one back. Also forgets the token. */
export const setZoomFetchForTests = (f: typeof fetch | null): void => {
  fetchImpl = f ?? ((...a) => fetch(...a));
  token = null;
};

export const zoomConfigured = (): boolean => !!config.zoom;

/** The Zoom endpoint without ids, query or account values, for a log line. */
const zoomEndpoint = (url: string): string => {
  try {
    const u = new URL(url);
    if (u.pathname.startsWith('/oauth/')) return '/oauth/token';
    return u.hostname === new URL(ZOOM_API).hostname ? u.pathname.replace(/^\/v2/, '') : '/recording-download';
  } catch {
    return '{unknown}';
  }
};

/** ADR 0141: every failed Zoom call at error level (endpoint, status, Zoom's numeric code only; no token or body text). */
const logZoomFailure = async (url: string, res: Response | null) => {
  let code: number | null = null;
  if (res) code = await res.clone().json().then((j: { code?: unknown }) => (typeof j?.code === 'number' ? j.code : null), () => null);
  console.error('Zoom call failed', JSON.stringify({ endpoint: zoomEndpoint(url), status: res?.status ?? null, code }));
};

const call = async (url: string, init: RequestInit): Promise<Response> => {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    await logZoomFailure(url, null);
    throw new ZoomError('FAILED');
  }
  if (!res.ok) await logZoomFailure(url, res);
  return res;
};

const accessToken = async (now = Date.now()): Promise<string> => {
  if (token && token.expiresAt > now + 60_000) return token.value;
  const z = config.zoom;
  if (!z) throw new ZoomError('NOT_ZOOM');
  const res = await call(`${ZOOM_OAUTH_URL}?grant_type=account_credentials&account_id=${encodeURIComponent(z.accountId)}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${z.clientId}:${z.clientSecret}`).toString('base64')}` },
  });
  if (!res.ok) throw new ZoomError(res.status === 400 || res.status === 401 || res.status === 403 ? 'NOT_ZOOM' : 'FAILED', res.status);
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new ZoomError('FAILED', res.status);
  token = { value: j.access_token, expiresAt: now + (j.expires_in ?? 3600) * 1000 };
  return token.value;
};

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** One listing path: the whole account first; the app's own user when the account listing is not allowed. */
const listRecordings = async (path: string, from: Date, to: Date, link: string): Promise<ZoomMeeting | null | 'DENIED'> => {
  let next = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ from: ymd(from), to: ymd(to), page_size: '300' });
    if (next) q.set('next_page_token', next);
    const res = await call(`${ZOOM_API}${path}?${q}`, { headers: { Authorization: `Bearer ${await accessToken()}` } });
    if (res.status === 400 || res.status === 403 || res.status === 404) return 'DENIED';
    if (res.status === 401) throw new ZoomError('NOT_ZOOM', 401);
    if (res.status === 429) throw new ZoomError('FAILED', 429);
    if (!res.ok) throw new ZoomError('FAILED', res.status);
    const j = (await res.json().catch(() => ({}))) as { meetings?: ZoomMeeting[]; next_page_token?: string };
    const hit = matchZoomMeeting(j.meetings ?? [], link);
    if (hit) return hit;
    next = j.next_page_token ?? '';
    if (!next) return null;
  }
  return null;
};

/** The Zoom recording behind a saved share link, found around the meeting's date. */
export const findZoomRecording = async (link: string, around: Date): Promise<ZoomMeeting> => {
  if (!zoomConfigured()) throw new ZoomError('NOT_ZOOM');
  const from = new Date(around.getTime() - SEARCH_DAYS * DAY);
  const to = new Date(Math.min(around.getTime() + SEARCH_DAYS * DAY, Date.now() + DAY));
  for (const path of ['/accounts/me/recordings', '/users/me/recordings']) {
    const hit = await listRecordings(path, from, to, link);
    if (hit && hit !== 'DENIED') return hit;
  }
  throw new ZoomError('NOT_ZOOM');
};

/** Downloads the recording's VTT transcript. NO_TRANSCRIPT when Zoom made none (audio transcript is off). */
export const downloadTranscript = async (m: ZoomMeeting): Promise<string> => {
  const file = transcriptFileOf(m);
  if (!file?.download_url) throw new ZoomError('NO_TRANSCRIPT');
  let url: URL;
  try {
    url = new URL(file.download_url);
  } catch {
    throw new ZoomError('FAILED');
  }
  // The token goes only to Zoom's own hosts.
  if (url.protocol !== 'https:' || !/(?:^|\.)zoom\.(?:us|com)$/i.test(url.hostname)) throw new ZoomError('FAILED');
  const res = await call(url.toString(), { headers: { Authorization: `Bearer ${await accessToken()}` }, redirect: 'follow' });
  if (res.status === 404) throw new ZoomError('NO_TRANSCRIPT', 404);
  if (res.status === 401 || res.status === 403) throw new ZoomError('NOT_ZOOM', res.status);
  if (!res.ok) throw new ZoomError('FAILED', res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_VTT_BYTES) throw new ZoomError('FAILED');
  return buf.toString('utf8');
};
