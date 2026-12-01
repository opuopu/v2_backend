import { enqueueWithData } from '../../lib/jobQueue';
import { prisma } from '../../lib/prisma';
import { onlineUsers } from '../../lib/realtime';
import { pushEnabled, sendPush, type PushResult } from '../../lib/webPush';

// Who gets a push for a new chat message, and what it says (ADR 0029, ADR 0030: groups only).
// Runs in the worker; the request that sent the message only queues a job.

export const CHAT_PUSH_QUEUE = 'chatPush';
export type ChatPushJob = { messageId: string };

const PREVIEW_CHARS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
export const UNUSED_DAYS = 60;

/** Queues the push for a saved message. A failure is logged and never fails sending. */
export const queueChatPush = async (messageId: bigint): Promise<void> => {
  if (!pushEnabled()) return;
  try {
    await enqueueWithData(CHAT_PUSH_QUEUE, { messageId: messageId.toString() } satisfies ChatPushJob, { retryLimit: 0, retryDelay: 0, retryBackoff: false });
  } catch (err) {
    console.warn('Chat push not queued', (err as Error).message);
  }
};

export type PushPayload = { conversationId: string; messageId: string; title: string; body: string; tag: string; url: string };

/**
 * The people to push and the payload for each. Mentions and @all (both are in mentionIds) always
 * count, even in a muted chat. Any other message only reaches someone who turned on "Notify me for all
 * group messages" and has not muted the chat. Never the sender, people who left, or anyone not active.
 * Only people with a saved browser and no open portal tab are kept (presence that cannot be read keeps all).
 */
export const planChatPush = async (messageId: bigint, now: Date = new Date()): Promise<{ userId: string; payload: PushPayload; mention: boolean }[]> => {
  const m = await prisma.message.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      conversationId: true,
      senderId: true,
      type: true,
      body: true,
      deletedAt: true,
      mentionIds: true,
      sender: { select: { fullName: true } },
      conversation: { select: { name: true, type: true } },
    },
  });
  if (!m || m.deletedAt || m.type === 'SYSTEM' || m.conversation.type === 'DIRECT') return [];
  const members = await prisma.conversationMember.findMany({
    where: {
      conversationId: m.conversationId,
      leftAt: null,
      userId: { not: m.senderId },
      user: { accountStatus: 'ACTIVE', deletedAt: null, notifyPush: true, pushSubscriptions: { some: {} } },
    },
    select: { userId: true, mutedUntil: true, user: { select: { pushAllGroupMessages: true, pushShowPreview: true } } },
  });
  const mentioned = new Set(m.mentionIds);
  const wanted = members.filter((x) => {
    if (mentioned.has(x.userId)) return true;
    const muted = x.mutedUntil !== null && x.mutedUntil.getTime() > now.getTime();
    return !muted && x.user.pushAllGroupMessages;
  });
  if (wanted.length === 0) return [];
  const online = new Set(await onlineUsers(wanted.map((x) => x.userId)));

  const chatName = m.conversation.name ?? 'Group';
  // Attachments are never put in the payload, not even their names.
  const text = m.body ? m.body.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS) : 'Sent a file';
  const senderName = m.sender.fullName;
  return wanted
    .filter((x) => !online.has(x.userId))
    .map((x) => {
      const base = { conversationId: m.conversationId, messageId: m.id.toString(), tag: m.conversationId, url: `/chat/${m.conversationId}` };
      // With "Show message preview" off the payload names nobody and holds no text.
      const payload: PushPayload = x.user.pushShowPreview ? { ...base, title: chatName, body: `${senderName}: ${text}` } : { ...base, title: 'New message', body: '' };
      return { userId: x.userId, payload, mention: mentioned.has(x.userId) };
    });
};

// ADR 0051: one push sender for notices and chat.
export const PUSH_CONCURRENCY = 10;
export const PUSH_TRIES = 3;
/** Cut-off per try; the library is given the same timeout in lib/webPush. */
export const PUSH_TIMEOUT_MS = 5_000;
/** Wait before the 2nd and 3rd try. */
export const PUSH_BACKOFF_MS = [500, 1500];

type Sub = { id: string; endpoint: string; p256dh: string; auth: string };
export type PushDelivery = { sub: Sub; payload: object; urgency: 'normal' | 'high' };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One try, cut off after PUSH_TIMEOUT_MS even if the library's own timeout does not fire. */
const tryOnce = async (d: PushDelivery): Promise<PushResult> => {
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<PushResult>((r) => {
    timer = setTimeout(() => r('failed'), PUSH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([sendPush(d.sub, d.payload, { urgency: d.urgency }), cut]);
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Sends the pushes 10 at a time. A 5xx or 429 answer is tried again (3 tries in total, with back-off); a 404
 * or 410 deletes that subscription. One push failing never stops the others. lastUsedAt and the deletes are
 * one statement each for the whole batch. Never throws.
 */
export const deliverPushes = async (
  items: PushDelivery[],
  now: Date = new Date(),
  opts: { backoffMs?: number[] } = {},
): Promise<{ sent: number; removed: number; failed: number }> => {
  const backoff = opts.backoffMs ?? PUSH_BACKOFF_MS;
  const sent: string[] = [];
  const gone: string[] = [];
  let failed = 0;
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const d = items[next++];
      let result: PushResult = 'failed';
      for (let attempt = 1; attempt <= PUSH_TRIES; attempt++) {
        result = await tryOnce(d);
        if (result !== 'retry' || attempt === PUSH_TRIES) break;
        await sleep(backoff[attempt - 1] ?? backoff[backoff.length - 1] ?? 0);
      }
      if (result === 'sent') sent.push(d.sub.id);
      else if (result === 'gone') gone.push(d.sub.id);
      else failed += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(PUSH_CONCURRENCY, items.length) }, lane));
  try {
    if (sent.length) await prisma.pushSubscription.updateMany({ where: { id: { in: sent } }, data: { lastUsedAt: now } });
  } catch (err) {
    console.warn('Push lastUsedAt update failed', (err as Error).message);
  }
  let removed = 0;
  try {
    if (gone.length) removed = (await prisma.pushSubscription.deleteMany({ where: { id: { in: gone } } })).count;
  } catch (err) {
    console.warn('Push subscription cleanup failed', (err as Error).message);
  }
  if (failed) console.warn(`Push: ${failed} of ${items.length} not delivered`);
  return { sent: sent.length, removed, failed };
};

/** Sends the pushes for one message. 404/410 removes that browser; other failures are logged and skipped. */
export const deliverChatPush = async (messageId: bigint, now: Date = new Date()): Promise<{ sent: number; removed: number }> => {
  const plan = await planChatPush(messageId, now);
  if (plan.length === 0) return { sent: 0, removed: 0 };
  const subs = await prisma.pushSubscription.findMany({
    where: { userId: { in: plan.map((p) => p.userId) } },
    select: { id: true, userId: true, endpoint: true, p256dh: true, auth: true },
  });
  const items: PushDelivery[] = plan.flatMap((p) =>
    subs.filter((x) => x.userId === p.userId).map((s) => ({ sub: s, payload: p.payload, urgency: p.mention ? ('high' as const) : ('normal' as const) })),
  );
  const { sent, removed } = await deliverPushes(items, now);
  return { sent, removed };
};

/**
 * ADR 0031: a push for a non-chat notice (a client meeting). Only people with a saved browser and no open
 * portal tab; with "Show message preview" off the push holds no client details. Never throws.
 */
export type NoticePush = { title: string; body: string; tag: string; url: string; projectName?: string; type?: string };

export const pushNotice = async (
  userIds: string[],
  notice: NoticePush,
  now: Date = new Date(),
): Promise<void> => {
  if (!pushEnabled() || userIds.length === 0) return;
  try {
    const people = await prisma.user.findMany({
      // ADR 0043: only people with Web Push on.
      where: { id: { in: [...new Set(userIds)] }, accountStatus: 'ACTIVE', deletedAt: null, notifyPush: true, pushSubscriptions: { some: {} } },
      select: { id: true, pushShowPreview: true, pushSubscriptions: { select: { id: true, endpoint: true, p256dh: true, auth: true } } },
    });
    if (people.length === 0) return;
    // ADR 0051: one batched presence call for everyone.
    const online = new Set(await onlineUsers(people.map((p) => p.id)));
    const items: PushDelivery[] = people
      .filter((x) => !online.has(x.id))
      .flatMap((p) => {
        const payload = p.pushShowPreview ? notice : { ...notice, body: '' };
        return p.pushSubscriptions.map((s) => ({ sub: s, payload, urgency: 'high' as const }));
      });
    await deliverPushes(items, now);
  } catch (err) {
    console.warn('Notice push failed', (err as Error).message);
  }
};

/** Daily: browsers not pushed to for 60 days, and any left from people who are no longer active. */
export const cleanupPushSubscriptions = async (now: Date = new Date()): Promise<number> => {
  const cutoff = new Date(now.getTime() - UNUSED_DAYS * DAY_MS);
  const { count } = await prisma.pushSubscription.deleteMany({
    where: {
      OR: [
        { lastUsedAt: { lt: cutoff } },
        { lastUsedAt: null, createdAt: { lt: cutoff } },
        { user: { OR: [{ accountStatus: { not: 'ACTIVE' } }, { deletedAt: { not: null } }] } },
      ],
    },
  });
  return count;
};
