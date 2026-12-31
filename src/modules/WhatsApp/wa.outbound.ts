import type { Prisma } from '../../../generated/prisma/client';
import { FILE_REMOVED } from '../File/file.kept';
import { prisma } from '../../lib/prisma';
import { getObjectBytes } from '../../lib/storage';
import { publishDcClient, publishDcStatus } from '../DirectClient/dc.events';
import { loadWaCredentials, type WaCredentials } from './wa.config';
import { isRetryable, waFailReason, WA_OPT_OUT_CODE, WA_UNDELIVERABLE_CODES } from './wa.errors';
import { graphSendMessage, graphUploadMedia, WaGraphError } from './wa.graph';
import { DC_CAPTION_KINDS, DC_CAPTION_MAX, dcFileLimit } from '../DirectClient/dc.limits';
import { enqueueSend } from './wa.queue';

// ADR 0140 §8: a saved QUEUED dc_messages row goes out through the `dc-send` job (pg-boss, singletonKey = message id,
// 5 retries with exponential backoff). The last failure sets FAILED with the reason. Retry (T-417) re-queues the same row.

export const enqueueDcSend = async (messageId: bigint): Promise<void> => {
  await enqueueSend(messageId);
};

const NOT_SET_UP = 'WhatsApp is not set up yet';
/** ADR 0140: templates (and automatic replies) stop for a client who opted out; free text inside the window is still sent. */
export const OPTED_OUT_NOT_SENT = 'This client opted out of WhatsApp messages. Templates and automatic replies are not sent.';

export class WaSendFailure extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

type Msg = Prisma.DcMessageGetPayload<{ include: { client: true; attachments: true; replyTo: { select: { waMessageId: true } } } }>;

/** Template parameters in the order of the template's placeholders. Names that are digits are positional. */
export const templateParameters = (names: string[], vars: unknown): Record<string, unknown>[] => {
  const v = (vars && typeof vars === 'object' ? vars : {}) as Record<string, unknown>;
  const list = Array.isArray(vars) ? (vars as unknown[]).map(String) : null;
  return names.map((name, i) => {
    const text = String(list ? (list[i] ?? '') : (v[name] ?? ''));
    return /^\d+$/.test(name) ? { type: 'text', text } : { type: 'text', parameter_name: name, text };
  });
};

const templatePayload = async (m: Msg): Promise<Record<string, unknown>> => {
  if (!m.templateName || !m.templateLanguage) throw new WaSendFailure('The template is missing', null, false);
  const tpl = await prisma.waTemplate.findUnique({ where: { name_language: { name: m.templateName, language: m.templateLanguage } }, select: { variables: true } });
  const names = Array.isArray(tpl?.variables) ? (tpl!.variables as unknown[]).map(String) : [];
  const parameters = templateParameters(names, m.templateVars);
  return {
    type: 'template',
    template: { name: m.templateName, language: { code: m.templateLanguage }, ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {}) },
  };
};

const uploadAttachment = async (creds: WaCredentials, a: Msg['attachments'][number]): Promise<string> => {
  if (a.waMediaId) return a.waMediaId;
  const limit = dcFileLimit(a.mimeType);
  if (!a.storageKey) throw new WaSendFailure(FILE_REMOVED, null, false);
  if (!limit) throw new WaSendFailure('WhatsApp does not accept this file type', null, false);
  const obj = await getObjectBytes(a.storageKey, limit.maxBytes);
  if (!obj) throw new WaSendFailure('The file is missing', null, false);
  const id = await graphUploadMedia(creds, obj.bytes, a.mimeType, a.fileName);
  await prisma.dcAttachment.update({ where: { id: a.id }, data: { waMediaId: id } });
  return id;
};

const mediaPayload = (kind: string, id: string, caption: string | null, fileName: string): Record<string, unknown> => ({
  type: kind,
  [kind]: { id, ...(caption ? { caption } : {}), ...(kind === 'document' ? { filename: fileName } : {}) },
});

/**
 * Sends the row and returns the WhatsApp id that stands for it. A row may carry up to 10 files (DC_MAX_ATTACHMENTS);
 * each goes as its own media message. The first carries the text as its caption; when it cannot (audio, or text over
 * 1024 characters) the text goes first as its own message. Statuses follow the first file's WhatsApp id.
 */
const sendRow = async (creds: WaCredentials, m: Msg): Promise<string> => {
  const to = m.client.whatsappNumber.replace(/^\+/, '');
  const context = m.replyTo?.waMessageId ? { context: { message_id: m.replyTo.waMessageId } } : {};
  if (m.kind === 'TEMPLATE') return graphSendMessage(creds, { to, ...(await templatePayload(m)) });
  const files = m.attachments;
  if (!files.length) {
    if (!m.body?.trim()) throw new WaSendFailure('The message is empty', null, false);
    return graphSendMessage(creds, { to, ...context, type: 'text', text: { preview_url: true, body: m.body } });
  }
  const first = files[0];
  const kind = dcFileLimit(first.mimeType)?.kind ?? 'document';
  const body = m.body?.trim() ? m.body : null;
  const captionFits = !!body && DC_CAPTION_KINDS.has(kind) && body.length <= DC_CAPTION_MAX;
  if (body && !captionFits) await graphSendMessage(creds, { to, ...context, type: 'text', text: { preview_url: true, body } });
  const firstId = await graphSendMessage(creds, { to, ...(captionFits || !body ? context : {}), ...mediaPayload(kind, await uploadAttachment(creds, first), captionFits ? body : null, first.fileName) });
  for (const a of files.slice(1)) {
    const k = dcFileLimit(a.mimeType)?.kind ?? 'document';
    await graphSendMessage(creds, { to, ...mediaPayload(k, await uploadAttachment(creds, a), null, a.fileName) });
  }
  return firstId;
};

/** Marks the row FAILED (only from QUEUED or SENT) and applies the reachability and opt-out rules. */
export const markSendFailed = async (messageId: bigint, code: number | null, reason: string): Promise<void> => {
  const m = await prisma.dcMessage.findUnique({ where: { id: messageId }, select: { clientId: true, sendStatus: true } });
  if (!m || (m.sendStatus !== 'QUEUED' && m.sendStatus !== 'SENT')) return;
  const clientChanged = await prisma.$transaction(async (tx) => {
    await tx.dcMessage.update({ where: { id: messageId }, data: { sendStatus: 'FAILED', failCode: code, failReason: reason, statusAt: new Date() } });
    return applyFailureToClient(tx, m.clientId, code);
  });
  await publishDcStatus(prisma, m.clientId, messageId);
  if (clientChanged) await publishDcClient(prisma, m.clientId);
};

/** 131026 and the other undeliverable codes set UNREACHABLE; 131050 sets optedOut. Returns whether the client changed. */
export const applyFailureToClient = async (tx: Prisma.TransactionClient, clientId: string, code: number | null): Promise<boolean> => {
  const data: Prisma.DirectClientUpdateInput = {};
  if (code !== null && WA_UNDELIVERABLE_CODES.has(code)) data.reachability = 'UNREACHABLE';
  if (code === WA_OPT_OUT_CODE) data.optedOut = true;
  if (!Object.keys(data).length) return false;
  await tx.directClient.update({ where: { id: clientId }, data });
  return true;
};

/**
 * The `dc-send` job. `final`: this is the last attempt pg-boss will make, so a retryable error ends as FAILED too.
 * Throws a retryable error so pg-boss tries again.
 */
export const runDcSend = async (messageId: bigint, opts: { final: boolean }): Promise<void> => {
  const m = await prisma.dcMessage.findUnique({
    where: { id: messageId },
    include: { client: true, attachments: true, replyTo: { select: { waMessageId: true } } },
  });
  // Already sent, or failed for good: nothing to do (the queue may run a job twice).
  if (!m || m.direction !== 'OUT' || m.sendStatus !== 'QUEUED' || m.waMessageId) return;
  // The client may have opted out after this row was queued.
  if (m.client.optedOut && (m.kind === 'TEMPLATE' || m.kind === 'AUTO_REPLY')) return markSendFailed(messageId, null, OPTED_OUT_NOT_SENT);
  await prisma.dcMessage.update({ where: { id: messageId }, data: { attempts: { increment: 1 } } });
  try {
    const creds = await loadWaCredentials();
    if (!creds) throw new WaSendFailure(NOT_SET_UP, null, false);
    const waId = await sendRow(creds, m);
    const now = new Date();
    // ADR 0140 §9: a template's WAITING reachability is set by T-417 when it is queued.
    const r = await prisma.dcMessage.updateMany({ where: { id: messageId, sendStatus: 'QUEUED' }, data: { waMessageId: waId, sendStatus: 'SENT', statusAt: now, failCode: null, failReason: null } });
    if (!r.count) await prisma.dcMessage.update({ where: { id: messageId }, data: { waMessageId: waId } });
    await publishDcStatus(prisma, m.clientId, messageId);
  } catch (err) {
    const { code, retryable, reason } = classify(err);
    if (retryable && !opts.final) throw err;
    await markSendFailed(messageId, code, reason);
  }
};

const classify = (err: unknown): { code: number | null; retryable: boolean; reason: string } => {
  if (err instanceof WaSendFailure) return { code: err.code, retryable: err.retryable, reason: err.message };
  if (err instanceof WaGraphError) return { code: err.code, retryable: isRetryable(err.status, err.code), reason: waFailReason(err.code, err.message) };
  return { code: null, retryable: true, reason: 'WhatsApp could not send this message' };
};
