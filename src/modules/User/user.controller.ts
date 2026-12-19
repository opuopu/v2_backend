import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as UserService from './user.service';
import { addTeamMemberBodySchema, listUsersQuerySchema, renameUserBodySchema, userIdSchema } from './user.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const userId = (req: Request): string => {
  const parsed = userIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'User not found');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const query = listUsersQuerySchema.parse(req.query);
  const { data, meta } = await UserService.listUsers(actor, tree, query);
  sendResponse(res, { statusCode: 200, success: true, message: 'Users found', data, meta });
});

const block = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await UserService.blockUser(actor, tree, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'User blocked', data: null });
});

const unblock = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await UserService.unblockUser(actor, tree, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'User unblocked', data: null });
});

const rename = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { fullName } = renameUserBodySchema.parse(req.body);
  const data = await UserService.renameUser(actor, tree, userId(req), fullName);
  sendResponse(res, { statusCode: 200, success: true, message: 'Name saved', data });
});

const remove = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await UserService.deleteUser(actor, tree, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'User deleted', data: null });
});

const restore = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  await UserService.restoreUser(actor, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'User restored', data: null });
});

const resetPassword = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await UserService.resetPassword(actor, tree, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Temporary password created', data });
});

const purge = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await UserService.purgeUser(actor, tree, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'User permanently deleted', data: null });
});

const addTeamMember = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const parsed = userIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Team not found');
  const input = addTeamMemberBodySchema.parse(req.body);
  const data = await UserService.addTeamMember(actor, tree, parsed.data, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Member added', data });
});

export const UserController = { rename, list, block, unblock, remove, restore, resetPassword, purge, addTeamMember };
