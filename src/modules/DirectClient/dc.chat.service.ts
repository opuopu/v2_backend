import { randomUUID } from 'crypto';
import { FILE_REMOVED } from '../File/file.kept';
import { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { headObject, presignUpload } from '../../lib/storage';
import { enqueueDcSend } from '../WhatsApp/wa.outbound';
import { MESSAGES_PER_MINUTE } from '../Message/message.constant';
import { dcChatScopeWhere } from './dc.access';
import { FORBIDDEN, NOT_FOUND, type DcCtx } from './dc.context';
import {
  dcChatClientSelect,
  dcChatItem,
  dcLastMessageSelect,
  dcMessageSelect,
  dcMessageView,
  dcUnreadTotal,
  publishDcMessage,
  publishDcStatus,
  publishDcUnread,
  type DcMessageView,
} from './dc.events';
import { DC_FILE_LIMITS, DC_TEXT_MAX, dcFileProblem } from './dc.limits';
import { DC_NAME_VAR, dcClientCan, dcSearchWhere, dcSeesContacts, HIDDEN_LABEL, windowClosesAt, windowOpen, withContactAccess, type DcClientInput } from './dc.view';
import { loadVisibleClient } from './dc.client.service';
import type { ChatsQuery, SendBody, TemplateSendBody } from './dc.validation';

// ADR 0140 §8: chats, messages and sends. A send saves a QUEUED row in one transaction, then queues the dc-send job.

export const WINDOW_CLOSED = 'The reply window is closed — send an approved template';
export const OPTED_OUT_TEMPLATE = 'This client opted out of WhatsApp messages. Only replies inside the reply window are possible.';
const ARCHIVED = 'This chat is archived';

// ADR 0140 §8: the same limit as chat sends, through the shared limiter with its own key prefix.
const sendLimiter = createSharedRateLimiter(newSharedRateLimitStore(), 'dc-send', { max: MESSAGES_PER_MINUTE, windowMs: 60_000 });

/** Queues the send. A failure to queue leaves the row QUEUED; the daily reconcile job picks it up (T-418). */
export const queueSend = async (messageId: bigint): Promise<void> => {
  try {
    await enqueueDcSend(messageId);
  } catch (err) {
    console.warn('Direct Clients send could not be queued', (err as Error).message);
  }
};

/** The chat if the viewer may open it (the Super Admin, or an active member who uses chats); otherwise 404. */
export const requireChat = async (ctx: DcCtx, clientId: string): Promise<DcClientInput> => {
  const c = await loadVisibleClient(ctx, clientId).catch(() => null);
  if (!c || !dcClientCan(ctx, c).chat) throw new AppError(404, NOT_FOUND);
  return c;
};

const requireSendable = async (ctx: DcCtx, clientId: string): Promise<DcClientInput> => {
  const c = await requireChat(ctx, clientId);
  if (!ctx.roles.writer) throw new AppError(403, 'You have view-only access.');
  if (c.status === 'ARCHIVED') throw new AppError(409, ARCHIVED);
  return c;
};

const limit = async (userId: string) => {
  const r = await sendLimiter.consume(userId);
  if (!r.allowed) throw new AppError(429, `You are sending messages too fast. Try again in ${Math.max(1, r.retryAfterSeconds)} seconds.`);
};

const loadView = async (ctx: DcCtx, id: bigint): Promise<DcMessageView> => {
  const msg = await prisma.dcMessage.findUniqueOrThrow({ where: { id }, select: dcMessageSelect });
  return dcMessageView(await withContactAccess(prisma, ctx, [msg.clientId]), msg);
};

// ---------------------------------------------------------------- chat list and header

export const listChats = async (ctx: DcCtx, q: ChatsQuery) => {
  const me = ctx.roles.userId;
  const where: Prisma.DirectClientWhereInput = {
    AND: [
      dcChatScopeWhere(ctx.roles, ctx.access),
      q.archived ? { status: 'ARCHIVED' } : { status: { not: 'ARCHIVED' } },
      dcSearchWhere(ctx.roles, q.search),
      q.filter === 'unread' ? { members: { some: { userId: me, leftAt: null, unreadCount: { gt: 0 } } } } : {},
      q.filter === 'waiting' ? { lastClientMessageAt: { gte: prisma.directClient.fields.lastMessageAt } } : {},
    ],
  };
  const rows = await prisma.directClient.findMany({
    where,
    select: { ...dcChatClientSelect, members: { where: { userId: me, leftAt: null }, select: { unreadCount: true } } },
    orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    take: q.limit + 1,
  });
  const page = rows.slice(0, q.limit);
  // The unread filter's line says how many chats it shows (first page only; later pages do not need it).
  const total = q.filter === 'unread' && !q.cursor ? await prisma.directClient.count({ where }) : undefined;
  const lastIds = page.map((r) => r.lastMessageId).filter((v): v is bigint => v !== null);
  const lasts = lastIds.length ? await prisma.dcMessage.findMany({ where: { id: { in: lastIds } }, select: dcLastMessageSelect }) : [];
  const byId = new Map(lasts.map((m) => [m.id.toString(), m]));
  const viewer = await withContactAccess(prisma, ctx, page.map((r) => r.id));
  return {
    items: page.map((r) => dcChatItem(viewer, r, r.lastMessageId ? (byId.get(r.lastMessageId.toString()) ?? null) : null, r.members[0]?.unreadCount ?? 0, ctx.tree)),
    nextCursor: rows.length > q.limit ? page[page.length - 1].id : null,
    ...(total !== undefined ? { total } : {}),
  };
};

export const chatHeader = async (ctx: DcCtx, clientId: string) => {
  const c = await requireChat(ctx, clientId);
  const can = dcClientCan(ctx, c);
  const show = dcSeesContacts(await withContactAccess(prisma, ctx, [clientId]), clientId);
  const memberCount = await prisma.dcMember.count({ where: { clientId, leftAt: null } });
  const archived = c.status === 'ARCHIVED';
  const readOnlyReason = archived ? ARCHIVED : !ctx.roles.writer ? 'You have view-only access' : null;
  const closes = windowClosesAt(c);
  return {
    clientId,
    title: show ? c.name : (c.projectName ?? HIDDEN_LABEL),
    subline: [show ? c.projectName : null, c.team?.name ?? null, c.opsManager?.fullName ?? null].filter(Boolean).join(' · '),
    windowClosesAt: closes ? closes.toISOString() : null,
    windowOpen: windowOpen(c),
    reachability: c.reachability,
    optedOut: c.optedOut,
    archived,
    memberCount,
    canOpenPanel: can.people,
    canSend: readOnlyReason === null,
    readOnlyReason,
  };
};

// ---------------------------------------------------------------- messages

export const listMessages = async (ctx: DcCtx, clientId: string, q: { before?: string; limit: number }) => {
  await requireChat(ctx, clientId);
  const viewer = await withContactAccess(prisma, ctx, [clientId]);
  const rows = await prisma.dcMessage.findMany({
    where: { clientId, ...(q.before ? { id: { lt: BigInt(q.before) } } : {}) },
    select: dcMessageSelect,
    orderBy: { id: 'desc' },
    take: q.limit + 1,
  });
  const page = rows.slice(0, q.limit).reverse();
  return {
    items: await Promise.all(page.map((m) => dcMessageView(viewer, m))),
    nextCursor: rows.length > q.limit && page.length ? page[0].id.toString() : null,
  };
};

const existing = (senderId: string, clientKey: string) =>
  prisma.dcMessage.findUnique({ where: { senderId_clientKey: { senderId, clientKey } }, select: { id: true, clientId: true } });

const uploadPrefix = (clientId: string, userId: string) => `direct-clients/${clientId}/up/${userId}/`;

const checkFiles = async (ctx: DcCtx, clientId: string, files: SendBody['attachments']) => {
  if (!files.length) return [];
  const keys = files.map((f) => f.key);
  if (new Set(keys).size !== keys.length) throw new AppError(400, 'The same file is attached twice');
  for (const f of files) {
    if (!f.key.startsWith(uploadPrefix(clientId, ctx.roles.userId))) throw new AppError(400, 'You can only attach your own uploads');
    const problem = dcFileProblem(f.mimeType, f.size);
    if (problem) throw new AppError(422, problem);
  }
  if ((await prisma.dcAttachment.count({ where: { storageKey: { in: keys } } })) > 0) throw new AppError(409, 'A file was already sent');
  const found = await Promise.all(files.map((f) => headObject(f.key)));
  files.forEach((f, i) => {
    const stored = found[i];
    if (!stored) throw new AppError(400, 'A file was not uploaded');
    if (stored.size !== f.size || (stored.contentType && stored.contentType !== f.mimeType)) throw new AppError(400, 'A file does not match what was uploaded');
  });
  return files.map((f) => ({ ...f, fileName: [...f.fileName].map((ch) => (ch === '/' || ch === '\\' || ch.charCodeAt(0) < 32 ? '_' : ch)).join('') }));
};

/** Saves our message and moves the chat's last message; our own message never raises anyone's unread count. */
const saveOut = async (tx: Prisma.TransactionClient, clientId: string, data: Omit<Prisma.DcMessageUncheckedCreateInput, 'clientId' | 'direction' | 'sendStatus'>, now: Date) => {
  const row = await tx.dcMessage.create({ data: { ...data, clientId, direction: 'OUT', sendStatus: 'QUEUED', statusAt: now, createdAt: now }, select: { id: true } });
  await tx.directClient.update({ where: { id: clientId }, data: { lastMessageId: row.id, lastMessageAt: now, lastOurReplyAt: now } });
  return row.id;
};

const sendResult = async (ctx: DcCtx, id: bigint, created: boolean, optedOut: boolean) => ({
  message: await loadView(ctx, id),
  created,
  optedOut,
});

export const sendMessage = async (ctx: DcCtx, clientId: string, body: SendBody) => {
  const c = await requireSendable(ctx, clientId);
  const me = ctx.roles.userId;
  const already = await existing(me, body.clientKey);
  if (already) {
    if (already.clientId !== clientId) throw new AppError(409, 'This clientKey was used in another chat');
    return sendResult(ctx, already.id, false, c.optedOut);
  }
  if (!windowOpen(c)) throw new AppError(409, WINDOW_CLOSED);
  const text = (body.body ?? '').trim() ? (body.body as string) : null;
  if (text && text.length > DC_TEXT_MAX) throw new AppError(422, `A WhatsApp message can be ${DC_TEXT_MAX} characters at most`);
  const replyToId = body.replyToId ? BigInt(body.replyToId) : null;
  if (replyToId !== null) {
    const target = await prisma.dcMessage.findUnique({ where: { id: replyToId }, select: { clientId: true } });
    if (!target || target.clientId !== clientId) throw new AppError(400, 'The message you reply to is not in this chat');
  }
  const files = await checkFiles(ctx, clientId, body.attachments);
  await limit(me);

  const now = new Date();
  let id: bigint;
  try {
    id = await prisma.$transaction((tx) =>
      saveOut(
        tx,
        clientId,
        {
          kind: files.length ? 'FILE' : 'TEXT',
          senderId: me,
          body: text,
          replyToId,
          clientKey: body.clientKey,
          attachments: { create: files.map((f) => ({ storageKey: f.key, fileName: f.fileName, mimeType: f.mimeType, size: f.size, state: 'READY' as const })) },
        },
        now,
      ),
    );
  } catch (err) {
    // Two requests with the same clientKey at the same moment: the second returns the first.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const dup = await existing(me, body.clientKey);
      if (dup && dup.clientId === clientId) return sendResult(ctx, dup.id, false, c.optedOut);
    }
    throw err;
  }
  await queueSend(id);
  await publishDcMessage(prisma, clientId, id);
  return sendResult(ctx, id, true, c.optedOut);
};

// ---------------------------------------------------------------- templates

export type SendableTemplate = { id: string; name: string; language: string; body: string; values: Record<string, string> };

const templateVariables = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// ADR 0140 §4/§5: "[client name]" and the project are filled in by the server, so a sender who may not see the client's
// name never has to know or type it. A placeholder left empty with one of these names takes the stored value.
const NAME_VAR = DC_NAME_VAR;
const PROJECT_VAR = /^(project|project_?name)$/i;
export type TemplateKnown = { name?: string | null; projectName?: string | null };
export const knownValue = (n: string, known: TemplateKnown): string => (NAME_VAR.test(n) ? (known.name ?? '') : PROJECT_VAR.test(n) ? (known.projectName ?? '') : '').trim();

/** The approved template with every placeholder filled; 422 when one is missing. */
export const loadSendableTemplate = async (templateId: string, variables: Record<string, string>, known: TemplateKnown = {}): Promise<SendableTemplate> => {
  const t = await prisma.waTemplate.findUnique({ where: { id: templateId }, select: { id: true, name: true, language: true, body: true, status: true, variables: true } });
  if (!t || t.status !== 'APPROVED') throw new AppError(422, 'Pick an approved template');
  const names = templateVariables(t.variables);
  const values: Record<string, string> = {};
  for (const n of names) {
    const v = (variables[n] ?? '').trim() || knownValue(n, known);
    if (!v) throw new AppError(422, `Fill in {{${n}}}`);
    values[n] = v;
  }
  let body = t.body;
  names.forEach((n, i) => {
    body = body.split(`{{${n}}}`).join(values[n]).split(`{{${i + 1}}}`).join(values[n]);
  });
  return { id: t.id, name: t.name, language: t.language, body, values };
};

/**
 * Saves a TEMPLATE message (QUEUED) in the caller's transaction. `templateVars` keeps the values by placeholder name,
 * in the template's order. The first template sent moves reachability from UNKNOWN to WAITING.
 */
export const createTemplateMessage = async (tx: Prisma.TransactionClient, ctx: DcCtx, clientId: string, t: SendableTemplate, clientKey: string): Promise<bigint> => {
  const now = new Date();
  const id = await saveOut(
    tx,
    clientId,
    { kind: 'TEMPLATE', senderId: ctx.roles.userId, body: t.body, clientKey, templateName: t.name, templateLanguage: t.language, templateVars: t.values },
    now,
  );
  await tx.directClient.updateMany({ where: { id: clientId, reachability: 'UNKNOWN' }, data: { reachability: 'WAITING' } });
  return id;
};

export const sendTemplate = async (ctx: DcCtx, clientId: string, body: TemplateSendBody) => {
  const c = await requireSendable(ctx, clientId);
  const me = ctx.roles.userId;
  const already = await existing(me, body.clientKey);
  if (already) {
    if (already.clientId !== clientId) throw new AppError(409, 'This clientKey was used in another chat');
    return sendResult(ctx, already.id, false, c.optedOut);
  }
  if (c.optedOut) throw new AppError(409, OPTED_OUT_TEMPLATE);
  const t = await loadSendableTemplate(body.templateId, body.variables, { name: c.name, projectName: c.projectName });
  await limit(me);
  const id = await prisma.$transaction((tx) => createTemplateMessage(tx, ctx, clientId, t, body.clientKey));
  await queueSend(id);
  await publishDcMessage(prisma, clientId, id);
  return sendResult(ctx, id, true, c.optedOut);
};

export const listTemplates = async (ctx: DcCtx) => {
  const a = ctx.access;
  if (!(a.useChats || a.manageClients || a.automation)) throw new AppError(403, FORBIDDEN);
  const rows = await prisma.waTemplate.findMany({ where: { status: 'APPROVED' }, orderBy: [{ name: 'asc' }, { language: 'asc' }] });
  return rows.map(templateView);
};

export const templateView = (t: { id: string; name: string; language: string; category: string; body: string; variables: unknown }) => ({
  id: t.id,
  name: t.name,
  language: t.language,
  category: t.category,
  body: t.body,
  variables: templateVariables(t.variables),
});

// ---------------------------------------------------------------- retry, read, files

export const retryMessage = async (ctx: DcCtx, messageId: string) => {
  const id = BigInt(messageId);
  const msg = await prisma.dcMessage.findUnique({ where: { id }, select: { clientId: true, direction: true, sendStatus: true, kind: true, client: { select: { optedOut: true } } } });
  if (!msg) throw new AppError(404, 'Message not found');
  await requireSendable(ctx, msg.clientId);
  if (msg.direction !== 'OUT' || msg.sendStatus !== 'FAILED') throw new AppError(409, 'Only a failed message can be sent again');
  // ADR 0140: templates stop once the client opted out.
  if (msg.kind === 'TEMPLATE' && msg.client.optedOut) throw new AppError(409, OPTED_OUT_TEMPLATE);
  // The retention job removed a file of it: there is nothing left to send.
  if (await prisma.dcAttachment.count({ where: { messageId: id, state: 'READY', storageKey: null } })) throw new AppError(409, FILE_REMOVED);
  // The old WhatsApp id goes in the same update: the send job skips a row that has one, and a late webhook for the
  // old id then finds no message and changes nothing.
  const moved = await prisma.dcMessage.updateMany({ where: { id, sendStatus: 'FAILED' }, data: { sendStatus: 'QUEUED', waMessageId: null, failCode: null, failReason: null, statusAt: new Date() } });
  if (moved.count) {
    await queueSend(id);
    await publishDcStatus(prisma, msg.clientId, id);
  }
  return loadView(ctx, id);
};

export const markRead = async (ctx: DcCtx, clientId: string, messageId: string) => {
  await requireChat(ctx, clientId);
  const me = ctx.roles.userId;
  const id = BigInt(messageId);
  const member = await prisma.dcMember.findUnique({ where: { clientId_userId: { clientId, userId: me } }, select: { leftAt: true, lastReadMessageId: true } });
  if (member && member.leftAt === null) {
    const upTo = member.lastReadMessageId !== null && member.lastReadMessageId > id ? member.lastReadMessageId : id;
    const left = await prisma.dcMessage.count({ where: { clientId, direction: 'IN', id: { gt: upTo } } });
    await prisma.dcMember.update({ where: { clientId_userId: { clientId, userId: me } }, data: { lastReadMessageId: upTo, unreadCount: left } });
    await publishDcUnread(prisma, me);
  }
  return { unread: await dcUnreadTotal(prisma, me) };
};

export const presignAttachment = async (ctx: DcCtx, clientId: string, body: { fileName: string; mimeType: string; size: number }) => {
  await requireSendable(ctx, clientId);
  const problem = dcFileProblem(body.mimeType, body.size);
  if (problem) throw new AppError(422, problem);
  const safe = body.fileName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120) || 'file';
  const key = `${uploadPrefix(clientId, ctx.roles.userId)}${randomUUID()}/${safe}`;
  const uploadUrl = await presignUpload(key, body.mimeType, body.size);
  return { key, uploadUrl, headers: { 'Content-Type': body.mimeType } };
};

export const getLimits = (ctx: DcCtx) => {
  const a = ctx.access;
  if (!(a.useChats || a.manageClients || a.automation)) throw new AppError(403, FORBIDDEN);
  return { textMax: DC_TEXT_MAX, files: DC_FILE_LIMITS };
};
