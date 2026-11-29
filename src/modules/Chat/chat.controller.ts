import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { z } from 'zod';
import { limitActions } from '../Message/rateLimits';
import { issueChatToken } from './chat.service';
import { recordSeen } from './lastSeen';

const token = catchAsync(async (req, res) => {
  // requireActor already refuses blocked, invited-only and deleted accounts.
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Chat token issued',
    data: { token: issueChatToken(req.actor.id) },
  });
});

export const seenBodySchema = z.object({ closing: z.boolean().optional() }).strict();

/** A heartbeat while a tab is connected (at most one write a minute) and a last call when it closes. */
const seen = catchAsync(async (req, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const { closing } = seenBodySchema.parse(req.body ?? {});
  await limitActions(req.actor.id);
  const data = await recordSeen(req.actor.id, closing === true);
  sendResponse(res, { statusCode: 200, success: true, message: 'Seen recorded', data });
});

export const ChatController = { token, seen };
