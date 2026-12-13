import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './notification.service';
import { listMutes, setMute } from './notification.mute';
import { isSuperAdmin } from '../../authz/rules';
import { getWaitingHours, setWaitingHours } from '../../lib/appSettings';
import { listNotificationsQuerySchema, notificationIdSchema, projectIdSchema, readItemSchema, seenSchema, waitingSettingSchema } from './notification.validation';

const me = (req: Request): string => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor.id;
};

const list = catchAsync(async (req, res) => {
  const query = listNotificationsQuerySchema.parse(req.query);
  const { data, nextCursor } = await Service.listMyNotifications(me(req), query);
  res.status(200).json({ success: true, message: 'Notifications found', data, meta: { limit: query.limit, nextCursor } });
});

/** ADR 0047: the bell, the Activity badge and the tab title read only this. */
const count = catchAsync(async (req, res) => {
  sendResponse(res, { statusCode: 200, success: true, message: 'Unread count', data: { count: await Service.unreadCount(me(req)) } });
});

/** T-327: the Activity badge in the menu reads this: unread urgent notices only. */
const urgent = catchAsync(async (req, res) => {
  sendResponse(res, { statusCode: 200, success: true, message: 'Urgent count', data: { count: await Service.urgentCount(me(req)) } });
});

const read = catchAsync(async (req, res) => {
  const parsed = notificationIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Notification not found');
  await Service.markRead(me(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Notification marked read', data: null });
});

/** ADR 0051: a live row is marked read by its eventId; only the caller's own row. */
const readEvent = catchAsync(async (req, res) => {
  const parsed = projectIdSchema.safeParse(req.params.eventId);
  if (!parsed.success) throw new AppError(404, 'Notification not found');
  await Service.markEventRead(me(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Notification marked read', data: null });
});

const readAll = catchAsync(async (req, res) => {
  const count = await Service.markAllRead(me(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Notifications marked read', data: { count } });
});

const readItem = catchAsync(async (req, res) => {
  const body = readItemSchema.parse(req.body);
  const count = await Service.markItemRead(me(req), body.projectId, body.itemId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Notifications marked read', data: { count } });
});

const seen = catchAsync(async (req, res) => {
  const body = seenSchema.parse(req.body);
  sendResponse(res, { statusCode: 200, success: true, message: 'Marked seen', data: await Service.markSeen(me(req), body.area) });
});

const mutes = catchAsync(async (req, res) => {
  sendResponse(res, { statusCode: 200, success: true, message: 'Muted projects', data: await listMutes(me(req)) });
});

const muteWith = (muted: boolean) =>
  catchAsync(async (req, res) => {
    me(req);
    const parsed = projectIdSchema.safeParse(req.params.projectId);
    if (!parsed.success || !req.orgTree) throw new AppError(404, 'Project not found');
    const data = await setMute(req.actor!, req.orgTree, parsed.data, muted);
    sendResponse(res, { statusCode: 200, success: true, message: muted ? 'Project muted' : 'Project unmuted', data });
  });

/** ADR 0047 (T-218): Super Admin only; technical notices never show to anyone else. */
const system = catchAsync(async (req, res) => {
  const actor = requireSuperAdmin(req);
  const query = listNotificationsQuerySchema.parse(req.query);
  const { data, nextCursor } = await Service.listSystemNotices(actor.id, query);
  res.status(200).json({ success: true, message: 'System notices found', data, meta: { limit: query.limit, nextCursor } });
});

const requireSuperAdmin = (req: Request) => {
  if (!req.actor || !isSuperAdmin(req.actor)) throw new AppError(403, 'Only a Super Admin can change this');
  return req.actor;
};

const getWaiting = catchAsync(async (req, res) => {
  requireSuperAdmin(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Setting found', data: { hours: await getWaitingHours() } });
});

const setWaiting = catchAsync(async (req, res) => {
  const actor = requireSuperAdmin(req);
  const body = waitingSettingSchema.parse(req.body);
  sendResponse(res, { statusCode: 200, success: true, message: 'Setting saved', data: { hours: await setWaitingHours(body.hours, actor.id) } });
});

export const NotificationController = { list, count, urgent, system, read, readEvent, readAll, readItem, seen, mutes, mute: muteWith(true), unmute: muteWith(false), getWaiting, setWaiting };
