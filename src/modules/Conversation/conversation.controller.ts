import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOT_FOUND } from './conversation.access';
import * as Service from './conversation.service';
import {
  addMembersBodySchema,
  createGroupBodySchema,
  idSchema,
  listConversationsQuerySchema,
  memberRoleBodySchema,
  muteBodySchema,
  transferBodySchema,
  updateConversationBodySchema,
} from './conversation.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const idOf = (value: unknown) => {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new AppError(404, NOT_FOUND);
  return parsed.data;
};

const createGroup = catchAsync(async (req, res) => {
  const data = await Service.createGroup(actorOf(req), createGroupBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Group created', data });
});

// One-to-one chats were removed (ADR 0030). The old route answers 403 so an old client gets a clear refusal.
const createDirect = catchAsync(async (req) => {
  actorOf(req);
  Service.refuseDirect();
});

const list = catchAsync(async (req, res) => {
  const { data, meta } = await Service.listMine(actorOf(req), listConversationsQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Conversations retrieved', data, meta });
});

const getOne = catchAsync(async (req, res) => {
  const data = await Service.getOne(actorOf(req), idOf(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: 'Conversation retrieved', data });
});

const update = catchAsync(async (req, res) => {
  const input = updateConversationBodySchema.parse(req.body);
  const data = await Service.updateConversation(actorOf(req), idOf(req.params.id), input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Conversation updated', data });
});

const addMembers = catchAsync(async (req, res) => {
  const { userIds } = addMembersBodySchema.parse(req.body);
  const data = await Service.addMembers(actorOf(req), idOf(req.params.id), userIds);
  sendResponse(res, { statusCode: 200, success: true, message: 'Members added', data });
});

const removeMember = catchAsync(async (req, res) => {
  const data = await Service.removeMember(actorOf(req), idOf(req.params.id), idOf(req.params.userId));
  sendResponse(res, { statusCode: 200, success: true, message: 'Member removed', data });
});

const promote = catchAsync(async (req, res) => {
  memberRoleBodySchema.parse(req.body);
  const data = await Service.promoteMember(actorOf(req), idOf(req.params.id), idOf(req.params.userId));
  sendResponse(res, { statusCode: 200, success: true, message: 'Member promoted', data });
});

const demote = catchAsync(async (req, res) => {
  const data = await Service.demoteMember(actorOf(req), idOf(req.params.id), idOf(req.params.userId));
  sendResponse(res, { statusCode: 200, success: true, message: 'Admin dismissed', data });
});

const leave = catchAsync(async (req, res) => {
  const data = await Service.leave(actorOf(req), idOf(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: 'You left the group', data });
});

const addable = catchAsync(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
  const data = await Service.listAddable(actorOf(req), idOf(req.params.id), q);
  sendResponse(res, { statusCode: 200, success: true, message: 'People retrieved', data });
});

const transferOwner = catchAsync(async (req, res) => {
  const { userId } = transferBodySchema.parse(req.body);
  const data = await Service.transferOwnership(actorOf(req), idOf(req.params.id), userId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Ownership transferred', data });
});

const pin = catchAsync(async (req, res) => {
  const data = await Service.setPinned(actorOf(req), idOf(req.params.id), true);
  sendResponse(res, { statusCode: 200, success: true, message: 'Chat pinned', data });
});

const unpin = catchAsync(async (req, res) => {
  const data = await Service.setPinned(actorOf(req), idOf(req.params.id), false);
  sendResponse(res, { statusCode: 200, success: true, message: 'Chat unpinned', data });
});

const mute = catchAsync(async (req, res) => {
  const { duration } = muteBodySchema.parse(req.body);
  const data = await Service.setMute(actorOf(req), idOf(req.params.id), duration);
  sendResponse(res, { statusCode: 200, success: true, message: 'Mute updated', data });
});

const byProject = catchAsync(async (req, res) => {
  const data = await Service.getByProject(actorOf(req), idOf(req.params.projectId));
  sendResponse(res, { statusCode: 200, success: true, message: 'Project group retrieved', data });
});

export const ConversationController = {
  byProject,
  createGroup,
  createDirect,
  list,
  getOne,
  update,
  addMembers,
  removeMember,
  promote,
  demote,
  leave,
  transferOwner,
  addable,
  pin,
  unpin,
  mute,
};
