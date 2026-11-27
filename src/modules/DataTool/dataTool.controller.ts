import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as DataToolService from './dataTool.service';
import { deleteRangeBodySchema } from './dataTool.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const deleteUpdateSheet = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = deleteRangeBodySchema.parse(req.body);
  const data = await DataToolService.deleteUpdateSheetRange(actor, input);
  sendResponse(res, { statusCode: 200, success: true, message: `Deleted ${data.deleted} Update Sheet entries`, data });
});

const deleteIssueSheet = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = deleteRangeBodySchema.parse(req.body);
  const data = await DataToolService.deleteIssueSheetRange(actor, input);
  sendResponse(res, { statusCode: 200, success: true, message: `Deleted ${data.deleted} Issue Sheet entries`, data });
});

export const DataToolController = { deleteUpdateSheet, deleteIssueSheet };
