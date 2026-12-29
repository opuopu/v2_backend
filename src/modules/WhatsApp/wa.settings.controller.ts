import type { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './wa.settings.service';
import { WA_WEBHOOK_PATH } from './wa.webhook';
import { waSettingsBody, waTestMessageBody } from './wa.settings.validation';

const actorId = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor.id;
};

/** The address to paste into Meta: this API's own host (behind the proxy, TRUST_PROXY gives https). */
const webhookUrl = (req: Request) => `${req.protocol}://${req.get('host')}${WA_WEBHOOK_PATH}`;

const parse = <T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: { message: string }[] } } }, v: unknown): T => {
  const r = schema.safeParse(v ?? {});
  if (!r.success) throw new AppError(422, r.error.issues[0]?.message ?? 'Check the form');
  return r.data;
};

const get = catchAsync(async (req, res) => {
  sendResponse(res, { statusCode: 200, success: true, message: 'WhatsApp settings', data: await Service.getWaSettings(webhookUrl(req)) });
});

const put = catchAsync(async (req, res) => {
  const data = await Service.putWaSettings(actorId(req), parse(waSettingsBody, req.body), webhookUrl(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'WhatsApp settings saved', data });
});

const verifyToken = catchAsync(async (req, res) => {
  sendResponse(res, { statusCode: 200, success: true, message: 'Verify token created', data: await Service.newVerifyToken(actorId(req)) });
});

const test = catchAsync(async (req, res) => {
  actorId(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Connection checked', data: await Service.testWaSettings(webhookUrl(req)) });
});

const syncTemplates = catchAsync(async (req, res) => {
  actorId(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Templates synced', data: await Service.syncTemplatesNow() });
});

const testMessage = catchAsync(async (req, res) => {
  actorId(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Test message sent', data: await Service.sendTestMessage(parse(waTestMessageBody, req.body)) });
});

export const WaSettingsController = { get, put, verifyToken, test, syncTemplates, testMessage };
