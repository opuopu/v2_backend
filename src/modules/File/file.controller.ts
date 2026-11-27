import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './file.service';
import { downloadUrlQuerySchema, uploadUrlBodySchema } from './file.validation';

const caller = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const uploadUrl = catchAsync(async (req, res) => {
  const body = uploadUrlBodySchema.parse(req.body);
  const data = await Service.createUploadUrl(caller(req), body);
  sendResponse(res, { statusCode: 200, success: true, message: 'Upload URL created', data });
});

const downloadUrl = catchAsync(async (req, res) => {
  const { key } = downloadUrlQuerySchema.parse(req.query);
  const data = await Service.createDownloadUrl(caller(req), key);
  sendResponse(res, { statusCode: 200, success: true, message: 'Download URL created', data });
});

export const FileController = { uploadUrl, downloadUrl };
