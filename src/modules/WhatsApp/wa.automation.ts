import { prisma } from '../../lib/prisma';
import { publishDcMessage } from '../DirectClient/dc.events';
import { windowOpen } from '../DirectClient/dc.view';
import { enqueueDcSend } from './wa.outbound';
import { DC_NOTICE, notifyDc } from '../DirectClient/dc.notify';
import { enqueueReminder, type DcReminderJob } from './wa.queue';

// ADR 0140 §10: reminders and the auto reply. Both start from an IN message, in the worker.

export type DcReminderRule = { id: string; enabled: boolean; after: number; unit: 'minutes' | 'hours'; notify: 'EVERYONE' | 'TEAM_LEADER' | 'MANAGERS' };

const AUTO_REPLY_GAP_MS = 12 * 60 * 60 * 1000;

/** The one dc_settings row (id = 1), created on first use. */
export const getDcSettings = () => prisma.dcSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });

export const reminderRules = (json: unknown): DcReminderRule[] =>
  (Array.isArray(json) ? json : []).filter(
    (r): r is DcReminderRule =>
      !!r && typeof r === 'object' && typeof r.id === 'string' && typeof r.after === 'number' && r.after > 0 && (r.unit === 'minutes' || r.unit === 'hours'),
  );

const delaySeconds = (r: DcReminderRule) => r.after * (r.unit === 'hours' ? 3600 : 60);

/** Messages that count as "we answered": ours, by a person. The auto reply and system lines do not. */
const OUR_REPLY_KINDS = ['TEXT', 'FILE', 'TEMPLATE'] as const;

/** Schedules one dc-reminder per enabled rule for this IN message. */
export const scheduleReminders = async (clientId: string, messageId: bigint): Promise<void> => {
  const settings = await getDcSettings();
  for (const r of reminderRules(settings.reminders)) {
    if (!r.enabled) continue;
    await enqueueReminder({ clientId, messageId: messageId.toString(), ruleId: r.id }, delaySeconds(r)).catch((err) =>
      console.warn('Reminder not queued', (err as Error).message),
    );
  }
};

/** The `dc-reminder` job: nothing when we replied after the IN message, otherwise notify the rule's people. */
export const runDcReminder = async (job: DcReminderJob): Promise<{ notified: number }> => {
  const messageId = BigInt(job.messageId);
  const [settings, client] = await Promise.all([
    getDcSettings(),
    prisma.directClient.findUnique({ where: { id: job.clientId }, select: { id: true, name: true, projectName: true, status: true } }),
  ]);
  const rule = reminderRules(settings.reminders).find((r) => r.id === job.ruleId && r.enabled);
  if (!rule || !client || client.status === 'ARCHIVED') return { notified: 0 };
  const replied = await prisma.dcMessage.count({
    where: { clientId: client.id, direction: 'OUT', kind: { in: [...OUR_REPLY_KINDS] }, senderId: { not: null }, id: { gt: messageId } },
  });
  if (replied) return { notified: 0 };
  const reasons =
    rule.notify === 'EVERYONE' ? undefined : rule.notify === 'TEAM_LEADER' ? (['TEAM_LEADER'] as const) : (['OPS_MANAGER', 'SALES_LEADER'] as const);
  const members = await prisma.dcMember.findMany({
    where: { clientId: client.id, leftAt: null, ...(reasons ? { reason: { in: [...reasons] } } : {}) },
    select: { userId: true },
  });
  const ids = members.map((m) => m.userId);
  if (!ids.length) return { notified: 0 };
  const { publish } = await prisma.$transaction((tx) => notifyDc(tx, ids, DC_NOTICE.REPLY_REMINDER, client, { after: rule.after, unit: rule.unit }));
  await publish();
  return { notified: ids.length };
};

/**
 * ADR 0140 §10: the auto reply goes out when it is on, nobody replied in the last 12 h, the last auto reply is more
 * than 12 h ago, the window is open and the client has not opted out. Returns the new message id, or null.
 */
export const maybeAutoReply = async (clientId: string, now: Date = new Date()): Promise<bigint | null> => {
  const settings = await getDcSettings();
  const text = settings.autoReplyText.trim();
  if (!settings.autoReplyEnabled || !text) return null;
  const since = new Date(now.getTime() - AUTO_REPLY_GAP_MS);
  const id = await prisma.$transaction(async (tx) => {
    // Locks the client row so two IN messages at once send one auto reply.
    await tx.$queryRaw`SELECT id FROM dc_clients WHERE id = ${clientId}::uuid FOR UPDATE`;
    const c = await tx.directClient.findUnique({ where: { id: clientId } });
    if (!c || c.optedOut || c.status === 'ARCHIVED' || !windowOpen(c, now)) return null;
    if (c.lastAutoReplyAt && c.lastAutoReplyAt > since) return null;
    if (c.lastOurReplyAt && c.lastOurReplyAt > since) return null;
    const recent = await tx.dcMessage.count({ where: { clientId, direction: 'OUT', kind: { in: [...OUR_REPLY_KINDS] }, senderId: { not: null }, createdAt: { gt: since } } });
    if (recent) return null;
    const m = await tx.dcMessage.create({ data: { clientId, direction: 'OUT', kind: 'AUTO_REPLY', body: text.slice(0, 4096), sendStatus: 'QUEUED' }, select: { id: true } });
    await tx.directClient.update({ where: { id: clientId }, data: { lastAutoReplyAt: now, lastMessageId: m.id, lastMessageAt: now } });
    return m.id;
  });
  if (id === null) return null;
  await enqueueDcSend(id).catch((err) => console.warn('Auto reply not queued', (err as Error).message));
  await publishDcMessage(prisma, clientId, id);
  return id;
};
