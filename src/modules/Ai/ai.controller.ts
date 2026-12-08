import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAiResult, startAiRun, startRunSchema } from './ai.service';
import { createDeliveryProofUpload, proofUploadSchema } from './features/deliveryProof';
import { BAD_AI_SETTINGS, getAiSettings, getAiStatus, requireAiAdmin, updateAiSettings, updateAiSettingsSchema } from './ai.settings';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const status = catchAsync(async (req, res) => {
  caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'AI status', data: await getAiStatus() });
});

const settings = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'AI settings', data: await getAiSettings(actor) });
});

const updateSettings = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  requireAiAdmin(actor);
  const body = updateAiSettingsSchema.safeParse(req.body);
  if (!body.success) throw new AppError(400, BAD_AI_SETTINGS);
  sendResponse(res, { statusCode: 200, success: true, message: 'AI settings saved', data: await updateAiSettings(actor, body.data) });
});

const run = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const body = startRunSchema.safeParse(req.body);
  if (!body.success) throw new AppError(400, 'This AI request is not valid.');
  sendResponse(res, { statusCode: 202, success: true, message: 'Writing…', data: await startAiRun(actor, tree, body.data) });
});

const result = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'AI result', data: await getAiResult(actor, String(req.params.id)) });
});

const proofUpload = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const body = proofUploadSchema.safeParse(req.body);
  if (!body.success) throw new AppError(400, 'This upload request is not valid.');
  sendResponse(res, { statusCode: 200, success: true, message: 'Upload URL created', data: await createDeliveryProofUpload(actor, tree, body.data) });
});

export const AiController = { status, settings, updateSettings, run, result, proofUpload };
