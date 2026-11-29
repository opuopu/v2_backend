import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOT_FOUND } from '../Conversation/conversation.access';
import { idSchema } from '../Conversation/conversation.validation';
import * as Service from './messageAction.service';
import { forwardMessage } from './forward.service';
import { starMessage, unstarMessage } from './star.service';
import { getLinkPreview } from './linkPreview.service';
import { editMessageBodySchema, forwardBodySchema, hideBodySchema, messageIdSchema, reactionBodySchema, reactionQuerySchema } from './message.validation';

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

const hide = catchAsync(async (req, res) => {
  const { messageIds } = hideBodySchema.parse(req.body);
  const data = await Service.hideMessages(actorOf(req), messageIds);
  sendResponse(res, { statusCode: 200, success: true, message: 'Messages deleted for you', data });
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

const edits = catchAsync(async (req, res) => {
  const data = await Service.listEdits(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Edit history retrieved', data });
});

const forward = catchAsync(async (req, res) => {
  const input = forwardBodySchema.parse(req.body);
  const data = await forwardMessage(actorOf(req), messageId(req), input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Message forwarded', data });
});

const star = catchAsync(async (req, res) => {
  const data = await starMessage(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Message starred', data });
});

const unstar = catchAsync(async (req, res) => {
  const data = await unstarMessage(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Star removed', data });
});

const linkPreview = catchAsync(async (req, res) => {
  const data = await getLinkPreview(actorOf(req), messageId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Link preview retrieved', data });
});

const pins = catchAsync(async (req, res) => {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, NOT_FOUND);
  const data = await Service.listPins(actorOf(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Pinned messages retrieved', data });
});

export const MessageActionController = { edit, remove, hide, react, unreact, pin, unpin, pins, edits, forward, star, unstar, linkPreview };
