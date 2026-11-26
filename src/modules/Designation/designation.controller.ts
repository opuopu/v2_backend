import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as DesignationService from './designation.service';
import {
  createDesignationBodySchema,
  designationIdSchema,
  listDesignationsQuerySchema,
  reorderDesignationsBodySchema,
  updateDesignationBodySchema,
} from './designation.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const list = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const query = listDesignationsQuerySchema.parse(req.query);
  const data = await DesignationService.listDesignations(actor, query.includeInactive === 'true');
  sendResponse(res, { statusCode: 200, success: true, message: 'Designations retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = createDesignationBodySchema.parse(req.body);
  const data = await DesignationService.createDesignation(actor, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Designation created', data });
});

const update = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const parsed = designationIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Designation not found');
  const input = updateDesignationBodySchema.parse(req.body);
  const data = await DesignationService.updateDesignation(actor, parsed.data, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Designation updated', data });
});

const reorder = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = reorderDesignationsBodySchema.parse(req.body);
  const data = await DesignationService.reorderDesignations(actor, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Designations reordered', data });
});

export const DesignationController = { list, create, update, reorder };
