import { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './userPhoto.service';

export const setPhotoBodySchema = z.object({ key: z.string().min(1).max(400) });

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const get = catchAsync(async (req, res) => {
  const data = await Service.getMyPhoto(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Photo retrieved', data });
});

const set = catchAsync(async (req, res) => {
  const { key } = setPhotoBodySchema.parse(req.body);
  const data = await Service.setMyPhoto(actorOf(req), key);
  sendResponse(res, { statusCode: 200, success: true, message: 'Photo updated', data });
});

const remove = catchAsync(async (req, res) => {
  const data = await Service.setMyPhoto(actorOf(req), null);
  sendResponse(res, { statusCode: 200, success: true, message: 'Photo removed', data });
});

export const UserPhotoController = { get, set, remove };
