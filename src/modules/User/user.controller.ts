import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as UserService from './user.service';
import { listUsersQuerySchema, userIdSchema } from './user.validation';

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

export const UserController = { list, block, unblock, remove, restore };
