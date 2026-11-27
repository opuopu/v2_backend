import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { issueChatToken } from './chat.service';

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

export const ChatController = { token };
