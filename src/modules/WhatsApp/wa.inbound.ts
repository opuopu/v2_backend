import { randomUUID } from 'crypto';
import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { putObject } from '../../lib/storage';
import { bumpUnreadForIn, publishDcClient, publishDcMessage, publishDcStatus } from '../DirectClient/dc.events';
import { fromWaId } from '../DirectClient/dc.phone';
import { maybeAutoReply, scheduleReminders } from './wa.automation';
import { loadWaCredentials, WA_CONFIG_ID } from './wa.config';
import { waFailReason } from './wa.errors';
import { graphDownloadMedia } from './wa.graph';
import { DC_INBOUND_MAX_BYTES } from '../DirectClient/dc.limits';
import { notifyDcUnassigned } from '../DirectClient/dc.notify';
import { applyFailureToClient } from './wa.outbound';

// ADR 0140 §8-10: the `wa-process-event` job. Messages are idempotent by waMessageId; statuses move forward only.

type WaMedia = { id?: string; mime_type?: string; caption?: string; filename?: string };
export type WaInMessage = {
  id: string;
  from: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  context?: { id?: string };
  image?: WaMedia;
  video?: WaMedia;
  audio?: WaMedia;
  document?: WaMedia;
  sticker?: WaMedia;
  edit?: { original_message_id?: string; message?: { type?: string; text?: { body?: string }; image?: WaMedia; video?: WaMedia; document?: WaMedia } };
  revoke?: { original_message_id?: string };
};
export type WaStatus = { id: string; status: string; timestamp?: string; errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[] };
type WaValue = { metadata?: { phone_number_id?: string }; contacts?: { wa_id?: string; profile?: { name?: string } }[]; messages?: WaInMessage[]; statuses?: WaStatus[] };
type WaPayload = { entry?: { changes?: { field?: string; value?: WaValue }[] }[] };

const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'] as const;
const RANK: Record<string, number> = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3 };
const STATUS_OF: Record<string, 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'> = { sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' };
/**
 * A status for a message we have not saved its id for yet (the send is still committing), or an edit or delete of a
 * message still being saved, is tried again for this long.
 */
const UNKNOWN_STATUS_RETRY_MS = 5 * 60 * 1000;

export class WaRetryLater extends Error {}

const extOf = (mime: string) => (mime.split('/')[1] ?? 'bin').split(';')[0].replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
const safeName = (s: string) => s.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';

/** Statuses move forward only (QUEUED < SENT < DELIVERED < READ); FAILED applies only from QUEUED or SENT. */
export const nextSendStatus = (current: string | null, incoming: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'): string | null => {
  if (!current || current === 'FAILED') return null;
  if (incoming === 'FAILED') return current === 'QUEUED' || current === 'SENT' ? 'FAILED' : null;
  return RANK[incoming] > RANK[current] ? incoming : null;
};

export const STOP_WORDS = new Set(['STOP', 'UNSUBSCRIBE']);

/** Processes one stored webhook event. Safe to run twice. */
export const processWaEvent = async (eventId: bigint, now: Date = new Date()): Promise<void> => {
  const ev = await prisma.waWebhookEvent.findUnique({ where: { id: eventId } });
  if (!ev || ev.processedAt) return;
  try {
    const payload = ev.payload as WaPayload;
    const mayRetry = now.getTime() - ev.receivedAt.getTime() < UNKNOWN_STATUS_RETRY_MS;
    // Once our number is saved, changes for another number on the same app are not ours.
    const ourNumber = (await prisma.waConfig.findUnique({ where: { id: WA_CONFIG_ID }, select: { phoneNumberId: true } }))?.phoneNumberId ?? null;
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field && change.field !== 'messages') continue;
        const v = change.value ?? {};
        const number = v.metadata?.phone_number_id;
        if (ourNumber && number && number !== ourNumber) continue;
        for (const m of v.messages ?? []) {
          const contact = v.contacts?.find((c) => c.wa_id === m.from) ?? v.contacts?.[0];
          await handleMessage(m, contact?.profile?.name ?? null, now, mayRetry);
        }
        for (const s of v.statuses ?? []) await handleStatus(s, mayRetry);
      }
    }
    await prisma.waWebhookEvent.update({ where: { id: eventId }, data: { processedAt: new Date(), attempts: { increment: 1 }, error: null } });
  } catch (err) {
    await prisma.waWebhookEvent.update({ where: { id: eventId }, data: { attempts: { increment: 1 }, error: String((err as Error).message).slice(0, 500) } });
    throw err;
  }
};

const handleStatus = async (s: WaStatus, mayRetry: boolean): Promise<void> => {
  const incoming = STATUS_OF[s.status];
  if (!incoming || !s.id) return;
  const m = await prisma.dcMessage.findUnique({ where: { waMessageId: s.id }, select: { id: true, clientId: true, sendStatus: true, direction: true } });
  if (!m) {
    if (mayRetry) throw new WaRetryLater(`Status for an unknown message ${s.id}`);
    return;
  }
  if (m.direction !== 'OUT') return;
  const next = nextSendStatus(m.sendStatus, incoming);
  if (!next) return;
  const err = s.errors?.[0];
  const code = typeof err?.code === 'number' ? err.code : null;
  const clientChanged = await prisma.$transaction(async (tx) => {
    const r = await tx.dcMessage.updateMany({
      where: { id: m.id, sendStatus: m.sendStatus },
      data: {
        sendStatus: next as 'SENT' | 'DELIVERED' | 'READ' | 'FAILED',
        statusAt: new Date(),
        ...(next === 'FAILED' ? { failCode: code, failReason: waFailReason(code, err?.error_data?.details ?? err?.message ?? err?.title) } : {}),
      },
    });
    if (!r.count) return false;
    if (next === 'FAILED') return applyFailureToClient(tx, m.clientId, code);
    if (next === 'DELIVERED' || next === 'READ') {
      // ADR 0140 §9: delivered or read on any OUT message sets DELIVERED, unless already VERIFIED.
      const u = await tx.directClient.updateMany({ where: { id: m.clientId, reachability: { notIn: ['VERIFIED', 'DELIVERED'] } }, data: { reachability: 'DELIVERED' } });
      return u.count > 0;
    }
    return false;
  });
  await publishDcStatus(prisma, m.clientId, m.id);
  if (clientChanged) await publishDcClient(prisma, m.clientId);
};

const handleMessage = async (m: WaInMessage, profileName: string | null, now: Date, mayRetry = false): Promise<void> => {
  if (!m.id || !m.from) return;
  if (m.type === 'reaction') return;
  if (m.type === 'edit') return handleEdit(m, mayRetry);
  if (m.type === 'revoke') return handleRevoke(m, mayRetry);
  if (await prisma.dcMessage.findUnique({ where: { waMessageId: m.id }, select: { id: true } })) return;
  const phone = fromWaId(m.from);
  if (!phone) return;

  const mediaType = MEDIA_TYPES.find((t) => m.type === t && m[t]?.id);
  const media = mediaType ? m[mediaType]! : null;
  const body = m.type === 'text' ? (m.text?.body ?? '') : (media?.caption ?? null);
  // Anything else (location, contacts, unsupported...) is kept as a short line so nobody misses that the client wrote.
  const text = body ?? (media ? null : `[${m.type} message — open WhatsApp to see it]`);
  const word = (m.type === 'text' ? (m.text?.body ?? '') : '').trim().toUpperCase();

  const res = await prisma.$transaction(async (tx) => {
    const { client, created, reopened } = await findOrCreateClient(tx, phone, profileName);
    const replyTo = m.context?.id ? await tx.dcMessage.findFirst({ where: { clientId: client.id, waMessageId: m.context.id }, select: { id: true } }) : null;
    const saved = await tx.dcMessage.create({
      data: {
        clientId: client.id,
        direction: 'IN',
        kind: media ? 'FILE' : 'TEXT',
        body: text,
        waMessageId: m.id,
        contextWaId: m.context?.id ?? null,
        replyToId: replyTo?.id ?? null,
        ...(media
          ? {
              attachments: {
                create: {
                  fileName: safeName(media.filename || `${mediaType}-${m.id.slice(-8)}.${extOf(media.mime_type ?? '')}`),
                  mimeType: media.mime_type ?? 'application/octet-stream',
                  size: 0,
                  waMediaId: media.id,
                  state: 'PENDING',
                },
              },
            }
          : {}),
      },
      select: { id: true },
    });
    // lastMessageId, lastMessageAt and lastClientMessageAt are set by bumpUnreadForIn (T-417) from this message.
    const data: Prisma.DirectClientUpdateInput = {
      reachability: 'VERIFIED',
      ...(profileName ? { waProfileName: profileName } : {}),
    };
    if (STOP_WORDS.has(word)) data.optedOut = true;
    if (word === 'START') data.optedOut = false;
    await tx.directClient.update({ where: { id: client.id }, data });
    await bumpUnreadForIn(tx, client.id, saved.id);
    let publishNotice: (() => Promise<void>) | null = null;
    if (created) publishNotice = (await notifyDcUnassigned(tx, client)).publish;
    return { clientId: client.id, messageId: saved.id, created, reopened, publishNotice, hasMedia: !!media };
  });

  if (res.hasMedia) await downloadMedia(res.clientId, res.messageId);
  await publishDcMessage(prisma, res.clientId, res.messageId);
  if (res.created || res.reopened) await publishDcClient(prisma, res.clientId);
  if (res.publishNotice) await res.publishNotice();
  await scheduleReminders(res.clientId, res.messageId);
  await maybeAutoReply(res.clientId, now);
};

/** The client for this number: a new UNASSIGNED one for an unknown number, an ARCHIVED one reopened (audited). */
const findOrCreateClient = async (tx: Prisma.TransactionClient, phone: { e164: string; country: string | null }, profileName: string | null) => {
  // Serialises two first messages from one new number (the unique number would fail the second insert anyway).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dc-number:${phone.e164}`}))`;
  const found = await tx.directClient.findUnique({ where: { whatsappNumber: phone.e164 } });
  if (found) {
    if (found.status !== 'ARCHIVED') return { client: found, created: false, reopened: false };
    const client = await tx.directClient.update({ where: { id: found.id }, data: { status: 'ACTIVE', archivedAt: null } });
    await tx.dcAuditLog.create({ data: { clientId: found.id, actorId: null, action: 'CLIENT_REOPENED', changes: { by: 'inbound message' } } });
    return { client, created: false, reopened: true };
  }
  const client = await tx.directClient.create({
    data: { name: (profileName?.trim() || phone.e164).slice(0, 200), whatsappNumber: phone.e164, countryCode: phone.country, status: 'UNASSIGNED', waProfileName: profileName, createdById: null },
  });
  return { client, created: true, reopened: false };
};

/** Downloads every PENDING file of the message to S3 under direct-clients/{clientId}/. A failure marks it FAILED. */
export const downloadMedia = async (clientId: string, messageId: bigint): Promise<void> => {
  const files = await prisma.dcAttachment.findMany({ where: { messageId, state: 'PENDING', waMediaId: { not: null } } });
  if (!files.length) return;
  const creds = await loadWaCredentials();
  for (const f of files) {
    try {
      if (!creds) throw new Error('WhatsApp is not set up');
      const { bytes, mimeType } = await graphDownloadMedia(creds, f.waMediaId!, DC_INBOUND_MAX_BYTES);
      const key = `direct-clients/${clientId}/${randomUUID()}-${f.fileName}`;
      await putObject(key, bytes, mimeType);
      await prisma.dcAttachment.update({ where: { id: f.id }, data: { storageKey: key, size: bytes.length, mimeType, state: 'READY' } });
    } catch (err) {
      console.warn('WhatsApp file not downloaded', (err as Error).name);
      await prisma.dcAttachment.update({ where: { id: f.id }, data: { state: 'FAILED' } });
    }
  }
};

const handleEdit = async (m: WaInMessage, mayRetry: boolean): Promise<void> => {
  const id = m.edit?.original_message_id;
  if (!id) return;
  const e = m.edit?.message;
  const body = e?.text?.body ?? e?.image?.caption ?? e?.video?.caption ?? e?.document?.caption;
  if (body === undefined) return;
  const orig = await prisma.dcMessage.findUnique({ where: { waMessageId: id }, select: { id: true, clientId: true, body: true, originalBody: true, direction: true, clientDeletedAt: true } });
  if (!orig && mayRetry) throw new WaRetryLater(`Edit of an unknown message ${id}`);
  if (!orig || orig.direction !== 'IN' || orig.clientDeletedAt || orig.body === body) return;
  await prisma.dcMessage.update({ where: { id: orig.id }, data: { body, originalBody: orig.originalBody ?? orig.body, clientEditedAt: new Date() } });
  await publishDcMessage(prisma, orig.clientId, orig.id);
};

const handleRevoke = async (m: WaInMessage, mayRetry: boolean): Promise<void> => {
  const id = m.revoke?.original_message_id;
  if (!id) return;
  const orig = await prisma.dcMessage.findUnique({ where: { waMessageId: id }, select: { id: true, clientId: true, direction: true, clientDeletedAt: true } });
  if (!orig && mayRetry) throw new WaRetryLater(`Delete of an unknown message ${id}`);
  if (!orig || orig.direction !== 'IN' || orig.clientDeletedAt) return;
  // ADR 0140 §8: shows "Client deleted this message"; the text is not kept.
  await prisma.dcMessage.update({ where: { id: orig.id }, data: { clientDeletedAt: new Date(), body: null, originalBody: null } });
  await publishDcMessage(prisma, orig.clientId, orig.id);
};
