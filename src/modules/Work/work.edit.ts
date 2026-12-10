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
import { EDIT_WINDOW_MS, MAX_TEXT, MIN_TEXT, PROGRESS_STEP } from './work.constant';
import { getProject, loadProject, sidesOf } from './work.service';
import { keepNotHeld } from './work.holding';

// T-326: a Daily log has no Cancel; its author may edit the note and the progress for 15 minutes after sending.
//
//   Who     the person who sent it, still acting on the project (not a Viewer). Anyone else gets 403; a project
//           the caller cannot see answers 404, so the item id tells nothing.
//   What    DAILY_LOG only (409 for any other kind or a cancelled item), inside EDIT_WINDOW_MS of createdAt (409).
//   Effect  the item's text and progress. The order's progress follows only while this is still the order's
//           latest Daily log. One POSTED event with meta { edited: true } carries the change to open threads.

export const ONLY_AUTHOR = 'Only the person who sent it can edit it';
export const ONLY_DAILY_LOG = 'Only a Daily log can be edited';
export const EDIT_CLOSED = 'A Daily log can be edited for 15 minutes after sending.';

export const editBodySchema = z.object({
  body: z.string().max(MAX_TEXT),
  progress: z.number({ invalid_type_error: 'Pick a progress from 0 to 100%' }).optional(),
});
export type EditBody = z.infer<typeof editBodySchema>;

export const editDailyLog = async (actor: Actor, tree: OrgTree, id: string, body: EditBody, now: Date = new Date()) => {
  const item = await prisma.workItem.findUnique({
    where: { id },
    select: { id: true, projectId: true, kind: true, orderId: true, createdById: true, createdAt: true, cancelledAt: true, progress: true },
  });
  if (!item) throw new AppError(404, 'Item not found');
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, item.projectId).catch(keepNotHeld('Item not found'));
  if (actor.systemRole === 'VIEWER') throw new AppError(403, 'You have view-only access.');
  const side = actingSide(actor, scope, sidesOf(p));
  if (!side || item.createdById !== actor.id) throw new AppError(403, ONLY_AUTHOR);
  if (item.kind !== 'DAILY_LOG' || item.cancelledAt) throw new AppError(409, ONLY_DAILY_LOG);
  if (now.getTime() - item.createdAt.getTime() > EDIT_WINDOW_MS) throw new AppError(409, EDIT_CLOSED);

  const text = stripTags(body.body).trim();
  if (text.length < MIN_TEXT) throw new AppError(400, "Write a short note about today's work.");
  const progress = body.progress ?? item.progress ?? 0;
  if (!Number.isInteger(progress) || progress < 0 || progress > 100 || progress % PROGRESS_STEP !== 0) {
    throw new AppError(400, 'Pick a progress from 0 to 100%, in steps of 10');
  }

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workItem.updateMany({ where: { id, createdById: actor.id, kind: 'DAILY_LOG', cancelledAt: null }, data: { body: text, progress } });
    if (count !== 1) throw new AppError(409, 'Someone else just changed this. Refresh the project.');
    if (item.orderId) {
      const newer = await tx.workItem.count({ where: { orderId: item.orderId, kind: 'DAILY_LOG', cancelledAt: null, createdAt: { gt: item.createdAt } } });
      if (newer === 0) await tx.order.update({ where: { id: item.orderId }, data: { progress } });
    }
    await logEvent(tx, { projectId: item.projectId, itemId: id, orderId: item.orderId, type: 'POSTED', actorId: actor.id, side, meta: { edited: true } }, now);
  });
  return getProject(actor, tree, item.projectId, { peek: true });
};

/** POST /work/items/:id/edit { body, progress? } */
export const editItemHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new AppError(404, 'Item not found');
  const data = await editDailyLog(req.actor, req.orgTree, id.data, editBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Daily log updated', data });
});
