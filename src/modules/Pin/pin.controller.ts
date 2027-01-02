import type { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { listPins, pinChat, removePin } from './pin.service';

const idOf = (req: Request): string => {
  const id = z.string().uuid().safeParse(req.params.projectId);
  if (!id.success) throw new AppError(404, 'Project not found');
  return id.data;
};

const actorOf = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

export const listPinsHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Pinned chats', data: await listPins(actor, tree) });
});

export const pinHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Pinned', data: await pinChat(actor, tree, idOf(req)) });
});

export const unpinHandler = catchAsync(async (req: Request, res) => {
  const { actor } = actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Unpinned', data: await removePin(actor, idOf(req)) });
});
