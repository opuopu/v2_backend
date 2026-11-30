import { Request } from 'express';
import AppError from '../../errors/AppError';
import { pushEnabled } from '../../lib/webPush';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { limitActions } from '../Message/rateLimits';
import * as Service from './push.service';
import { subscribeSchema, subscriptionIdSchema, unsubscribeSchema } from './push.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const publicKey = catchAsync(async (req, res) => {
  actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Push key retrieved', data: Service.publicKey() });
});

const subscribe = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  await limitActions(actor.id);
  const body = subscribeSchema.parse(req.body);
  if (!pushEnabled()) throw new AppError(503, 'Push notifications are not set up on this server');
  const data = await Service.subscribe(actor.id, body, req.get('user-agent') ?? null);
  sendResponse(res, { statusCode: 200, success: true, message: 'Browser saved for notifications', data });
});

const unsubscribe = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  await limitActions(actor.id);
  const { endpoint } = unsubscribeSchema.parse(req.body);
  const data = await Service.unsubscribe(actor.id, endpoint);
  sendResponse(res, { statusCode: 200, success: true, message: 'Browser removed from notifications', data });
});

const devices = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Devices retrieved', data: await Service.listDevices(actor.id) });
});

const removeDevice = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  await limitActions(actor.id);
  const parsed = subscriptionIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Device not found');
  const data = await Service.removeDevice(actor.id, parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Device removed from notifications', data });
});

export const PushController = { publicKey, subscribe, unsubscribe, devices, removeDevice };
