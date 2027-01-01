import { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { syncRunsQuerySchema } from '../Work/work.validation';
import * as Service from './sync.service';

const context = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const statusNow = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.syncStatusNow(actor, tree);
  const message = `Status synced. ${data.changed} project${data.changed === 1 ? '' : 's'} changed.`;
  sendResponse(res, { statusCode: 200, success: true, message, data });
});

const webhook = catchAsync(async (req, res) => {
  const data = await Service.handleWebhook(req.header('x-sync-secret'));
  sendResponse(res, {
    statusCode: 202,
    success: true,
    message: data.ran ? 'Status synced' : 'Status synced recently; skipped',
    data,
  });
});

const status = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.syncStatus(actor, tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sync status retrieved', data });
});

const runs = catchAsync(async (req, res) => {
  const { actor } = context(req);
  const { page, limit } = syncRunsQuerySchema.parse(req.query);
  const { rows, meta } = await Service.listRuns(actor, page, limit);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sync runs retrieved', data: rows, meta });
});

/** ADR 0151: PUT /sync/fill-delivered-by { on }. */
const fillBody = z.object({ on: z.boolean() });
const setFill = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { on } = fillBody.parse(req.body);
  const data = await Service.setFillDeliveredBy(actor, tree, on);
  sendResponse(res, { statusCode: 200, success: true, message: on ? 'Empty Delivered By cells will be filled' : 'Delivered By cells will not be filled', data });
});

export const SyncController = { statusNow, webhook, status, runs, setFill };
