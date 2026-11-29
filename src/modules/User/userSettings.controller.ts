import { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { notificationSettingsSchema } from '../Push/push.validation';
import * as Service from './userSettings.service';

export const privacyBodySchema = z.object({ showLastSeen: z.boolean() }).strict();

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const get = catchAsync(async (req, res) => {
  const data = await Service.getMySettings(actorOf(req).id);
  sendResponse(res, { statusCode: 200, success: true, message: 'Settings retrieved', data });
});

const privacy = catchAsync(async (req, res) => {
  const body = privacyBodySchema.parse(req.body);
  const data = await Service.setPrivacy(actorOf(req).id, body);
  sendResponse(res, { statusCode: 200, success: true, message: 'Settings updated', data });
});

const notifications = catchAsync(async (req, res) => {
  const body = notificationSettingsSchema.parse(req.body);
  const data = await Service.setNotifications(actorOf(req).id, body);
  sendResponse(res, { statusCode: 200, success: true, message: 'Settings updated', data });
});

export const UserSettingsController = { get, privacy, notifications };
