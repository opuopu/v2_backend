import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './notification.service';
import { listNotificationsQuerySchema, notificationIdSchema } from './notification.validation';

const me = (req: Request): string => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor.id;
};

const list = catchAsync(async (req, res) => {
  const query = listNotificationsQuerySchema.parse(req.query);
  const { data, nextCursor, unreadCount } = await Service.listMyNotifications(me(req), query);
  res.status(200).json({
    success: true,
    message: 'Notifications found',
    data,
    meta: { limit: query.limit, nextCursor, unreadCount },
  });
});

const read = catchAsync(async (req, res) => {
  const parsed = notificationIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Notification not found');
  await Service.markRead(me(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Notification marked read', data: null });
});

const readAll = catchAsync(async (req, res) => {
  const count = await Service.markAllRead(me(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Notifications marked read', data: { count } });
});

export const NotificationController = { list, read, readAll };
