import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as InviteService from './invite.service';
import { acceptInviteBodySchema, createInviteBodySchema } from './invite.validation';

const create = catchAsync(async (req, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const input = createInviteBodySchema.parse(req.body);
  const data = await InviteService.createInvite(req.actor, req.orgTree, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Invite sent', data });
});

const accept = catchAsync(async (req, res) => {
  await InviteService.limitAccept(req.ip ?? 'unknown');
  const input = acceptInviteBodySchema.parse(req.body);
  await InviteService.acceptInvite(input);
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Invite accepted. You can now log in.',
    data: null,
  });
});

export const InviteController = { create, accept };
