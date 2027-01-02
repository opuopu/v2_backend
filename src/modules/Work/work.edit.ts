import type { Request } from 'express';
import { z } from 'zod';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { actingSide, workScope } from './work.access';
import { logEvent } from './work.actions';
import { MAX_TEXT, MIN_TEXT, PROGRESS_STEP } from './work.constant';
import { NO_EDIT_KINDS, windowOf } from './work.itemRules';
import { requireThreadOpen } from './work.archive';
import { MIN_WORDS, TOO_SHORT, wordCount } from './work.validation';
import { getProject, loadProject, sidesOf } from './work.service';
import { keepNotHeld } from './work.holding';
import { requireCleanText } from '../Flow/flow.words';
import { keepMentionTokens, notifyOrderMentions, resolveOrderMentions } from './work.mentions';

// T-326, ADR 0079: the author edits their own message. A Daily log: the note and the progress, for 15 minutes (the
// order's progress follows only while it is still the order's latest Daily log). Any other message: its text, for
// 20 minutes (ADR 0097 §8). Client wants update has no text and the Portal Bot's Request delivery is not a person's.
//
//   Who     the person who sent it, still acting on the project (not a Viewer). Anyone else gets 403; a project
//           the caller cannot see answers 404, so the item id tells nothing.
//   Effect  the text (and a Daily log's progress) and editedAt. One POSTED event with meta { edited: true } carries
//           the change to open threads.

export const ONLY_AUTHOR = 'Only the person who sent it can edit it';
export const ONLY_DAILY_LOG = 'This message cannot be edited';
export const EDIT_CLOSED = 'A Daily log can be edited for 15 minutes after sending.';
export const MESSAGE_EDIT_CLOSED = 'A message can be edited for 20 minutes after sending.';

export const editBodySchema = z.object({
  body: z.string().max(MAX_TEXT),
  progress: z.number({ invalid_type_error: 'Pick a progress from 0 to 100%' }).optional(),
});
export type EditBody = z.infer<typeof editBodySchema>;

export const editDailyLog = async (actor: Actor, tree: OrgTree, id: string, body: EditBody, now: Date = new Date()) => {
  const item = await prisma.workItem.findUnique({
    where: { id },
    select: { id: true, projectId: true, kind: true, orderId: true, createdById: true, createdAt: true, cancelledAt: true, progress: true, fromSide: true, updateType: true, mentionIds: true, qcState: true },
  });
  if (!item) throw new AppError(404, 'Item not found');
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, item.projectId, { noTeam: true }).catch(keepNotHeld('Item not found'));
  if (actor.systemRole === 'VIEWER') throw new AppError(403, 'You have view-only access.');
  const side = actingSide(actor, scope, sidesOf(p));
  if (!side || item.createdById !== actor.id) throw new AppError(403, ONLY_AUTHOR);
  if (NO_EDIT_KINDS.includes(item.kind) || item.cancelledAt) throw new AppError(409, ONLY_DAILY_LOG);
  const daily = item.kind === 'DAILY_LOG';
  if (now.getTime() - item.createdAt.getTime() > windowOf(item.kind)) throw new AppError(409, daily ? EDIT_CLOSED : MESSAGE_EDIT_CLOSED);
  // ADR 0078: no edits once the thread is read-only.
  await requireThreadOpen(p, now);

  const text = keepMentionTokens(stripTags(body.body).trim());
  if (daily && text.length < MIN_TEXT) throw new AppError(400, "Write a short note about today's work.");
  if (!daily && text.length < 1) throw new AppError(400, 'Write the message, or delete it.');
  // ADR 0097 §1: an edit keeps the 2-word rule of a new message (ADR 0095 §3).
  if (wordCount(text) < MIN_WORDS) throw new AppError(400, TOO_SHORT);
  // ADR 0102 §7: an edited Operation Draft or Delivery keeps the restricted-words rule of a new one.
  if (item.fromSide === 'OPERATION' && item.updateType !== 'UPDATE') await requireCleanText(text, item.projectId);
  const progress = daily ? (body.progress ?? item.progress ?? 0) : item.progress;
  if (daily && (typeof progress !== 'number' || !Number.isInteger(progress) || progress < 0 || progress > 100 || progress % PROGRESS_STEP !== 0)) {
    throw new AppError(400, 'Pick a progress from 0 to 100%, in steps of 10');
  }

  // ADR 0159: the mentions are checked again; only people newly named are notified.
  const mentioned = text.includes('<@') || item.mentionIds.length ? await resolveOrderMentions(item.projectId, item.orderId, actor.id, text) : { recipients: [], people: [] };
  const held = item.qcState === 'PENDING' || item.qcState === 'FAILED';
  const mentionIds = held ? mentioned.recipients.filter((id) => !mentioned.people.some((m) => m.id === id && (m.role === 'SALES' || m.role === 'SALES_LEAD'))) : mentioned.recipients;
  const added = mentionIds.filter((id) => !item.mentionIds.includes(id));

  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({
      where: { id, createdById: actor.id, kind: item.kind, cancelledAt: null },
      data: { body: text, mentionIds, editedAt: now, ...(daily ? { progress } : {}) },
    });
    if (count !== 1) throw new AppError(409, 'Someone else just changed this. Refresh the project.');
    if (daily && item.orderId) {
      const newer = await tx.workItem.count({ where: { orderId: item.orderId, kind: 'DAILY_LOG', cancelledAt: null, createdAt: { gt: item.createdAt } } });
      if (newer === 0) await tx.order.update({ where: { id: item.orderId }, data: { progress: progress as number } });
    }
    await logEvent(tx, { projectId: item.projectId, itemId: id, orderId: item.orderId, type: 'POSTED', actorId: actor.id, side, meta: { edited: true } }, now);
    return (await notifyOrderMentions(tx, added, { projectId: item.projectId, orderId: item.orderId, itemId: id, senderId: actor.id, text })).publish;
  });
  await publish();
  return getProject(actor, tree, item.projectId, { peek: true });
};

/** POST /work/items/:id/edit { body, progress? } */
export const editItemHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new AppError(404, 'Item not found');
  const data = await editDailyLog(req.actor, req.orgTree, id.data, editBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Message updated', data });
});
