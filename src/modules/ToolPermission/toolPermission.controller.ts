import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './toolPermission.service';
import { permissionSchema, userIdSchema } from './toolPermission.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const userId = (req: Request): string => {
  const parsed = userIdSchema.safeParse(req.params.userId);
  if (!parsed.success) throw new AppError(404, 'User not found');
  return parsed.data;
};

const permission = (req: Request) => {
  const parsed = permissionSchema.safeParse(req.params.permission);
  if (!parsed.success) throw new AppError(400, 'Unknown tool permission');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.listToolPermissions(actor, tree, userId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Tool permissions found', data });
});

const grant = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await Service.grantToolPermission(actor, tree, userId(req), permission(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Tool permission granted', data: null });
});

const revoke = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  await Service.revokeToolPermission(actor, userId(req), permission(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Tool permission revoked', data: null });
});

export const ToolPermissionController = { list, grant, revoke };
