import config from '../../config';
import type { WaCredentials } from './wa.config';

// ADR 0140 §9: the few Graph API calls we make. The base URL is config.wa.graphBase (WA_GRAPH_BASE), so tests use a
// mock server. The access token is sent only in the Authorization header and never logged.

const TIMEOUT_MS = 20_000;

export class WaGraphError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: number | null,
  ) {
    super(message);
    this.name = 'WaGraphError';
  }
}

type GraphErrorBody = { error?: { message?: string; code?: number; error_data?: { details?: string } } };

/** The token goes only to Graph itself or, for media, to an https address Graph handed us. */
const graphOrigin = () => new URL(config.wa.graphBase).origin;
const safeUrl = (url: string, allowOtherHttps: boolean): boolean => {
  try {
    const u = new URL(url);
    return u.origin === graphOrigin() || (allowOtherHttps && u.protocol === 'https:');
  } catch {
    return false;
  }
};

const call = async <T>(creds: Pick<WaCredentials, 'accessToken'>, path: string, init: RequestInit = {}): Promise<T> => {
  const url = path.startsWith('http') ? path : `${config.wa.graphBase}${path}`;
  if (!safeUrl(url, false)) throw new WaGraphError('Unexpected WhatsApp address', null, 0);
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${creds.accessToken}`, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new WaGraphError(`WhatsApp could not be reached (${(err as Error).name})`, null, null);
  }
  const json = (await res.json().catch(() => ({}))) as T & GraphErrorBody;
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new WaGraphError(e.error_data?.details || e.message || `WhatsApp answered ${res.status}`, res.status, typeof e.code === 'number' ? e.code : null);
  }
  return json;
};

const postJson = <T>(creds: WaCredentials, path: string, body: unknown) =>
  call<T>(creds, path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Sends one message (text, media, template); returns the WhatsApp message id. */
export const graphSendMessage = async (creds: WaCredentials, payload: Record<string, unknown>): Promise<string> => {
  const r = await postJson<{ messages?: { id: string }[] }>(creds, `/${creds.phoneNumberId}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', ...payload });
  const id = r.messages?.[0]?.id;
  if (!id) throw new WaGraphError('WhatsApp did not return a message id', 200, null);
  return id;
};

/** Uploads a file; returns the media id. */
export const graphUploadMedia = async (creds: WaCredentials, bytes: Buffer, mimeType: string, fileName: string): Promise<string> => {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
  const r = await call<{ id?: string }>(creds, `/${creds.phoneNumberId}/media`, { method: 'POST', body: form });
  if (!r.id) throw new WaGraphError('WhatsApp did not return a media id', 200, null);
  return r.id;
};

/** Downloads an inbound media file (the URL Graph gives is short-lived and needs the token). */
export const graphDownloadMedia = async (creds: WaCredentials, mediaId: string, maxBytes: number): Promise<{ bytes: Buffer; mimeType: string }> => {
  const meta = await call<{ url?: string; mime_type?: string; file_size?: number }>(creds, `/${encodeURIComponent(mediaId)}`);
  if (!meta.url) throw new WaGraphError('WhatsApp did not return a media URL', 200, null);
  if (!safeUrl(meta.url, true)) throw new WaGraphError('Unexpected media address', 400, null);
  if (meta.file_size && meta.file_size > maxBytes) throw new WaGraphError('The file is too large', 413, null);
  let res: Response;
  try {
    res = await fetch(meta.url, { headers: { Authorization: `Bearer ${creds.accessToken}` }, signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    throw new WaGraphError(`The file could not be downloaded (${(err as Error).name})`, null, null);
  }
  if (!res.ok) throw new WaGraphError(`The file could not be downloaded (${res.status})`, res.status, null);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > maxBytes) throw new WaGraphError('The file is too large', 413, null);
  return { bytes, mimeType: meta.mime_type || res.headers.get('content-type') || 'application/octet-stream' };
};

export const graphPhoneNumber = (creds: WaCredentials) =>
  call<{ display_phone_number?: string; verified_name?: string; id?: string }>(creds, `/${creds.phoneNumberId}?fields=display_phone_number,verified_name`);

export type GraphTemplate = {
  id: string;
  name: string;
  language: string;
  category?: string;
  status?: string;
  components?: { type: string; text?: string; format?: string }[];
};

/** Every template of the WhatsApp Business Account, following the pages. */
export const graphTemplates = async (creds: WaCredentials & { wabaId: string }): Promise<GraphTemplate[]> => {
  const out: GraphTemplate[] = [];
  let next: string | null = `/${creds.wabaId}/message_templates?fields=id,name,language,category,status,components&limit=100`;
  for (let page = 0; next && page < 50; page++) {
    const r: { data?: GraphTemplate[]; paging?: { next?: string } } = await call(creds, next);
    out.push(...(r.data ?? []));
    next = r.paging?.next ?? null;
  }
  return out;
};
