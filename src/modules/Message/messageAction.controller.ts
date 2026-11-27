import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOT_FOUND } from '../Conversation/conversation.access';
import { idSchema } from '../Conversation/conversation.validation';
import * as Service from './messageAction.service';
import { editMessageBodySchema, messageIdSchema, reactionBodySchema, reactionQuerySchema } from './message.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const messageId = (req: Request) => {
  const parsed = messageIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Message not found');
  return parsed.data;
};

const edit = catchAsync(async (req, res) => {
  const input = editMessageBodySchema.parse(req.body);
  const data = await Service.editMessage(actorOf(req), messageId(req), input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Message edited', data });
});

const remove = catchAsync(async (req, res) => {
  const data = await Service.deleteMessage(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Message deleted', data });
});

const react = catchAsync(async (req, res) => {
  const { emoji } = reactionBodySchema.parse(req.body);
  const data = await Service.addReaction(actorOf(req), messageId(req), emoji);
  sendResponse(res, { statusCode: 200, success: true, message: 'Reaction added', data });
});

const unreact = catchAsync(async (req, res) => {
  const { emoji } = reactionQuerySchema.parse(req.query);
  const data = await Service.removeReaction(actorOf(req), messageId(req), emoji);
  sendResponse(res, { statusCode: 200, success: true, message: 'Reaction removed', data });
});

const pin = catchAsync(async (req, res) => {
  const data = await Service.pinMessage(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Message pinned', data });
});

const unpin = catchAsync(async (req, res) => {
  const data = await Service.unpinMessage(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Message unpinned', data });
});

const pins = catchAsync(async (req, res) => {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, NOT_FOUND);
  const data = await Service.listPins(actorOf(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Pinned messages retrieved', data });
});

export const MessageActionController = { edit, remove, react, unreact, pin, unpin, pins };
