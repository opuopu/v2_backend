import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOT_FOUND } from '../Conversation/conversation.access';
import { idSchema } from '../Conversation/conversation.validation';
import * as Service from './message.service';
import { search as runSearch } from './search.service';
import { searchQuerySchema } from './search.validation';
import { listMessagesQuerySchema, markReadBodySchema, sendMessageBodySchema } from './message.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const conversationId = (req: Request) => {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, NOT_FOUND);
  return parsed.data;
};

const send = catchAsync(async (req, res) => {
  const input = sendMessageBodySchema.parse(req.body);
  const { message, created } = await Service.sendMessage(actorOf(req), conversationId(req), input);
  sendResponse(res, {
    statusCode: created ? 201 : 200,
    success: true,
    message: created ? 'Message sent' : 'Message already sent',
    data: message,
  });
});

const list = catchAsync(async (req, res) => {
  const query = listMessagesQuerySchema.parse(req.query);
  const data = await Service.listMessages(actorOf(req), conversationId(req), query);
  sendResponse(res, { statusCode: 200, success: true, message: 'Messages retrieved', data });
});

const read = catchAsync(async (req, res) => {
  const { messageId } = markReadBodySchema.parse(req.body ?? {});
  const data = await Service.markRead(actorOf(req), conversationId(req), messageId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Marked as read', data });
});

const unread = catchAsync(async (req, res) => {
  const data = await Service.unreadTotal(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Unread retrieved', data });
});

const typing = catchAsync(async (req, res) => {
  const data = await Service.typing(actorOf(req), conversationId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Typing sent', data });
});

const presence = catchAsync(async (req, res) => {
  const data = await Service.presence(actorOf(req), conversationId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Presence retrieved', data });
});

const search = catchAsync(async (req, res) => {
  const data = await runSearch(actorOf(req), searchQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Search results', data });
});

export const MessageController = { send, list, read, unread, typing, presence, search };
